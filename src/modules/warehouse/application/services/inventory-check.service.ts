import { Injectable, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, IsNull } from 'typeorm';
import {
    InventoryCheckEntity,
    InventoryCheckItemEntity,
    InventoryCheckDiscrepancy,
} from '../../infrastructure/persistence/entities/inventory-check.entity';
import { PositionEntity } from '../../infrastructure/persistence/entities/depot.entity';
import { StockBalanceEntity } from '../../infrastructure/persistence/entities/stock-balance.entity';
import { StockService } from './stock.service';

export interface CreateInventoryCheckFilters {
    categoryId?: string;
    supplierId?: string;
    itemId?: string;
    titulo?: string;
    observaciones?: string;
}

export interface SubmitBulkCheckItemDto {
    posicionId: string;
    posicionCodigo: string;
    tag: 'PENDIENTE' | 'CORRECTO' | 'FALTA' | 'SOBRA' | 'MOVIDO' | 'CANTIDAD_INCORRECTA' | 'A_CHEQUEAR' | 'POSICION_INCORRECTA';
    observacion?: string | null;
    notaLibre?: string | null;
    realQtyPrincipal?: number | null;
    realQtySecundaria?: number | null;
    stockSnapshot?: any[] | null;
    discrepancyData?: InventoryCheckDiscrepancy | null;
    checkedAt?: string | null;
}

export interface SubmitBulkCheckDto {
    depositoId: string;
    categoryId?: string | null;
    supplierId?: string | null;
    itemId?: string | null;
    titulo?: string | null;
    observaciones?: string | null;
    startedAt?: string | null;
    totalPositions: number;
    checkedPositions: number;
    correctCount: number;
    toCheckCount: number;
    incorrectCount: number;
    pendingCount: number;
    summaryData?: Record<string, any> | null;
    items: SubmitBulkCheckItemDto[];
}

export interface ApplyCheckActionDto {
    itemId: string; // InventoryCheckItemEntity.id
    resolution: 'AJUSTE_SUMA' | 'AJUSTE_RESTA' | 'TRASLADO' | 'BAJA_TOTAL';
    stockItemId: string;
    lotId: string;
    qtyPrincipal: number;
    qtySecundaria?: number | null;
    targetPositionId?: string | null;
    nota?: string | null;
}

interface ComputedCheckSummary {
    total: number;
    checked: number;
    correcto: number;
    falta: number;
    sobra: number;
    movido: number;
    cantidadIncorrecta: number;
    aChequear: number;
    incorrecta: number; // POSICION_INCORRECTA (vacía / no está)
    incorrectoTotal: number; // falta + sobra + movido + cantidadIncorrecta + incorrecta
    pendiente: number;
    appliedCount: number;
    completionPct: number;
    accuracyPct: number;
    issueBreakdown: Record<string, number>;
}

const INCORRECT_TAGS = new Set([
    'FALTA',
    'SOBRA',
    'MOVIDO',
    'CANTIDAD_INCORRECTA',
    'POSICION_INCORRECTA',
]);

@Injectable()
export class InventoryCheckService {
    constructor(
        @InjectRepository(InventoryCheckEntity) private readonly checkRepo: Repository<InventoryCheckEntity>,
        @InjectRepository(InventoryCheckItemEntity) private readonly itemRepo: Repository<InventoryCheckItemEntity>,
        @InjectRepository(PositionEntity) private readonly positionRepo: Repository<PositionEntity>,
        @InjectRepository(StockBalanceEntity) private readonly stockRepo: Repository<StockBalanceEntity>,
        private readonly stockService: StockService,
        private readonly dataSource: DataSource,
    ) {}

    private sortAlphanumeric(a: string, b: string): number {
        const regex = /[-]+/;
        const partsA = a.split(regex);
        const partsB = b.split(regex);

        for (let i = 0; i < Math.min(partsA.length, partsB.length); i++) {
            const numA = parseInt(partsA[i], 10);
            const numB = parseInt(partsB[i], 10);

            if (!isNaN(numA) && !isNaN(numB)) {
                if (numA !== numB) {
                    return numA - numB;
                }
            } else {
                const cmp = partsA[i].localeCompare(partsB[i], undefined, { numeric: true, sensitivity: 'base' });
                if (cmp !== 0) return cmp;
            }
        }
        return partsA.length - partsB.length;
    }

    private computeSummaryFromItems(items: InventoryCheckItemEntity[]): ComputedCheckSummary {
        let correcto = 0;
        let falta = 0;
        let sobra = 0;
        let movido = 0;
        let cantidadIncorrecta = 0;
        let aChequear = 0;
        let incorrecta = 0;
        let pendiente = 0;
        let appliedCount = 0;
        const issueBreakdown: Record<string, number> = {};

        for (const item of items) {
            switch (item.tag) {
                case 'CORRECTO':
                    correcto++;
                    break;
                case 'FALTA':
                    falta++;
                    break;
                case 'SOBRA':
                    sobra++;
                    break;
                case 'MOVIDO':
                    movido++;
                    break;
                case 'CANTIDAD_INCORRECTA':
                    cantidadIncorrecta++;
                    break;
                case 'A_CHEQUEAR':
                    aChequear++;
                    break;
                case 'POSICION_INCORRECTA':
                    incorrecta++;
                    break;
                default:
                    pendiente++;
                    break;
            }
            if (item.discrepancyData?.applied) {
                appliedCount++;
            }
            if (item.tag !== 'CORRECTO' && item.tag !== 'PENDIENTE' && item.observacion) {
                const key = item.observacion.trim();
                if (key) {
                    issueBreakdown[key] = (issueBreakdown[key] || 0) + 1;
                }
            }
        }

        const total = items.length;
        const checked = total - pendiente;
        const incorrectoTotal = falta + sobra + movido + cantidadIncorrecta + incorrecta;
        const completionPct = total > 0 ? Math.round((checked / total) * 100) : 0;
        const accuracyPct = checked > 0 ? Math.round((correcto / checked) * 100) : 0;

        return {
            total,
            checked,
            correcto,
            falta,
            sobra,
            movido,
            cantidadIncorrecta,
            aChequear,
            incorrecta,
            incorrectoTotal,
            pendiente,
            appliedCount,
            completionPct,
            accuracyPct,
            issueBreakdown,
        };
    }

    /**
     * Recomputes lightweight counters on the parent check row using a SQL GROUP BY
     * so we never load all items/JSONB into memory during item updates.
     */
    private async syncCheckCounters(checkId: string): Promise<void> {
        const rows: { tag: string; cnt: string }[] = await this.itemRepo
            .createQueryBuilder('i')
            .select('i.tag', 'tag')
            .addSelect('COUNT(*)', 'cnt')
            .where('i.checkId = :checkId', { checkId })
            .groupBy('i.tag')
            .getRawMany();

        let total = 0;
        let correcto = 0;
        let aChequear = 0;
        let incorrecto = 0;
        let pendiente = 0;

        for (const r of rows) {
            const count = Number(r.cnt || 0);
            total += count;
            if (r.tag === 'CORRECTO') correcto += count;
            else if (r.tag === 'A_CHEQUEAR') aChequear += count;
            else if (INCORRECT_TAGS.has(r.tag)) incorrecto += count;
            else pendiente += count;
        }

        const checked = total - pendiente;
        const completionPct = total > 0 ? Math.round((checked / total) * 100) : 0;
        const accuracyPct = checked > 0 ? Math.round((correcto / checked) * 100) : 0;

        await this.checkRepo.update(checkId, {
            totalPositions: total,
            checkedPositions: checked,
            correctCount: correcto,
            toCheckCount: aChequear,
            incorrectCount: incorrecto,
            pendingCount: pendiente,
            completionPct,
            accuracyPct,
        });
    }

    async create(
        depositoId: string,
        userId: string,
        filters: CreateInventoryCheckFilters = {},
        forceClosePrevious = false,
    ) {
        const categoryId = filters?.categoryId || undefined;
        const supplierId = filters?.supplierId || undefined;
        const itemId = filters?.itemId || undefined;
        const titulo = filters?.titulo?.trim() || null;
        const observaciones = filters?.observaciones?.trim() || null;
        const hasFilters = Boolean(categoryId || supplierId || itemId);

        // 1. Verificar si ya hay un chequeo EN_PROGRESO para el mismo alcance
        const activeCheckQuery: any = {
            depositoId,
            status: 'EN_PROGRESO',
            categoryId: categoryId ? categoryId : IsNull(),
            supplierId: supplierId ? supplierId : IsNull(),
            itemId: itemId ? itemId : IsNull(),
        };

        const activeCheck = await this.checkRepo.findOne({
            where: activeCheckQuery,
        });
        if (activeCheck) {
            if (!forceClosePrevious) {
                throw new ConflictException(
                    'Ya existe un chequeo de inventario en progreso para este depósito y filtros. Retomalo o confirmá explícitamente cerrarlo antes de iniciar uno nuevo.'
                );
            }
            await this.complete(activeCheck.id);
        }

        // 2. Query stock balances for this depot (and optionally filter by category, supplier, item)
        let stockQuery = this.stockRepo.createQueryBuilder('sb')
            .innerJoinAndSelect('sb.batch', 'batch')
            .innerJoinAndSelect('batch.item', 'item')
            .leftJoinAndSelect('item.category', 'category')
            .leftJoinAndSelect('batch.supplier', 'supplier')
            .innerJoinAndSelect('sb.posicion', 'pos')
            .where('sb.depositoId = :depositoId', { depositoId })
            .andWhere('pos.activo = true')
            .andWhere('sb.qtyPrincipal > 0');

        if (categoryId) {
            stockQuery = stockQuery.andWhere('item.categoryId = :categoryId', { categoryId });
        }
        if (supplierId) {
            stockQuery = stockQuery.andWhere('(batch.supplierId = :supplierId OR sb.supplierId = :supplierId)', { supplierId });
        }
        if (itemId) {
            stockQuery = stockQuery.andWhere('sb.itemId = :itemId', { itemId });
        }

        const stocks = await stockQuery.getMany();

        // Group stocks by position
        const stockByPosition = new Map<string, { pos: PositionEntity; stocks: any[] }>();
        for (const stock of stocks) {
            if (!stock.posicion) continue;
            if (!stockByPosition.has(stock.posicionId)) {
                stockByPosition.set(stock.posicionId, { pos: stock.posicion, stocks: [] });
            }
            stockByPosition.get(stock.posicionId)!.stocks.push({
                itemId: stock.itemId,
                lotId: stock.lotId,
                supplierId: stock.batch?.supplierId || stock.supplierId || null,
                itemName: stock.batch?.item?.descripcion || null,
                itemCodigo: stock.batch?.item?.codigoInterno || null,
                categoryId: stock.batch?.item?.categoryId || null,
                categoryName: stock.batch?.item?.category?.nombre || null,
                lotNumber: stock.batch?.lotNumber || null,
                supplierName: stock.batch?.supplier?.name || null,
                unidadPrincipal: stock.batch?.item?.unidadPrincipal || 'kg',
                unidadSecundaria: stock.batch?.item?.unidadSecundaria || null,
                qtyPrincipal: Number(stock.qtyPrincipal),
                qtySecundaria: stock.qtySecundaria != null ? Number(stock.qtySecundaria) : null,
            });
        }

        let positionsToCheck: { id: string; codigo: string; stocks: any[] }[] = [];

        if (hasFilters) {
            positionsToCheck = Array.from(stockByPosition.entries()).map(([posId, data]) => ({
                id: posId,
                codigo: data.pos.codigo,
                stocks: data.stocks,
            }));
            if (positionsToCheck.length === 0) {
                throw new BadRequestException(
                    'No se encontraron posiciones con stock que coincidan con los filtros seleccionados.'
                );
            }
        } else {
            const positions = await this.positionRepo.find({
                where: { depositoId, activo: true },
            });
            positionsToCheck = positions.map(pos => ({
                id: pos.id,
                codigo: pos.codigo,
                stocks: stockByPosition.get(pos.id)?.stocks || [],
            }));
        }

        positionsToCheck.sort((a, b) => this.sortAlphanumeric(a.codigo, b.codigo));

        const totalPositions = positionsToCheck.length;

        // 3. Create Check and working Items
        const check = this.checkRepo.create({
            depositoId,
            categoryId: categoryId || null,
            supplierId: supplierId || null,
            itemId: itemId || null,
            userId,
            titulo,
            observaciones,
            status: 'EN_PROGRESO',
            totalPositions,
            checkedPositions: 0,
            correctCount: 0,
            toCheckCount: 0,
            incorrectCount: 0,
            pendingCount: totalPositions,
            completionPct: 0,
            accuracyPct: 0,
            items: positionsToCheck.map(pos =>
                this.itemRepo.create({
                    posicionId: pos.id,
                    posicionCodigo: pos.codigo,
                    tag: 'PENDIENTE',
                    stockSnapshot: pos.stocks,
                }),
            ),
        });

        return await this.checkRepo.save(check);
    }

    /**
     * Guarda un chequeo ya realizado localmente en un único request (bulk):
     * persiste la cabecera con todos los contadores y únicamente los ítems
     * con discrepancia o con observación/nota.
     */
    async submitBulk(userId: string, dto: SubmitBulkCheckDto) {
        if (!dto?.depositoId) {
            throw new BadRequestException('El depósito es obligatorio.');
        }

        const totalPositions = Math.max(0, Number(dto.totalPositions || 0));
        const checkedPositions = Math.max(0, Math.min(totalPositions, Number(dto.checkedPositions || 0)));
        const correctCount = Math.max(0, Number(dto.correctCount || 0));
        const toCheckCount = Math.max(0, Number(dto.toCheckCount || 0));
        const incorrectCount = Math.max(0, Number(dto.incorrectCount || 0));
        const pendingCount = Math.max(0, Number(dto.pendingCount ?? Math.max(0, totalPositions - checkedPositions)));

        const completionPct = totalPositions > 0 ? Math.round((checkedPositions / totalPositions) * 100) : 0;
        const accuracyPct = checkedPositions > 0 ? Math.round((correctCount / checkedPositions) * 100) : 0;

        // Asegurar que solo se guarden filas con problema o con observación/nota
        const itemsToPersist = (Array.isArray(dto.items) ? dto.items : []).filter((i) => {
            const hasObs = Boolean(i.observacion && i.observacion.trim().length > 0);
            const hasNote = Boolean(i.notaLibre && i.notaLibre.trim().length > 0);
            return (i.tag !== 'CORRECTO' && i.tag !== 'PENDIENTE') || hasObs || hasNote;
        });

        // Recalcular desglose y issueBreakdown en servidor para consistencia
        let falta = 0;
        let sobra = 0;
        let movido = 0;
        let cantidadIncorrecta = 0;
        let incorrecta = 0;
        const issueBreakdown: Record<string, number> = {};

        for (const item of itemsToPersist) {
            if (item.tag === 'FALTA') falta++;
            else if (item.tag === 'SOBRA') sobra++;
            else if (item.tag === 'MOVIDO') movido++;
            else if (item.tag === 'CANTIDAD_INCORRECTA') cantidadIncorrecta++;
            else if (item.tag === 'POSICION_INCORRECTA') incorrecta++;

            if (item.tag !== 'CORRECTO' && item.tag !== 'PENDIENTE' && item.observacion) {
                const key = item.observacion.trim();
                if (key) issueBreakdown[key] = (issueBreakdown[key] || 0) + 1;
            }
        }

        const now = new Date();
        const parsedStartedAt = dto.startedAt ? new Date(dto.startedAt) : now;
        const validStartedAt = isNaN(parsedStartedAt.getTime()) ? now : parsedStartedAt;

        const check = this.checkRepo.create({
            depositoId: dto.depositoId,
            categoryId: dto.categoryId || null,
            supplierId: dto.supplierId || null,
            itemId: dto.itemId || null,
            userId,
            titulo: dto.titulo?.trim() || null,
            observaciones: dto.observaciones?.trim() || null,
            status: 'COMPLETADO',
            startedAt: validStartedAt,
            completedAt: now,
            totalPositions,
            checkedPositions,
            correctCount,
            toCheckCount,
            incorrectCount,
            pendingCount,
            completionPct,
            accuracyPct,
            summaryData: {
                ...(dto.summaryData || {}),
                falta,
                sobra,
                movido,
                cantidadIncorrecta,
                incorrecta,
                appliedCount: 0,
                issueBreakdown,
                prunedCount: Math.max(0, totalPositions - itemsToPersist.length),
                bulkSubmitted: true,
            },
            items: itemsToPersist.map((it) =>
                this.itemRepo.create({
                    posicionId: it.posicionId,
                    posicionCodigo: it.posicionCodigo,
                    tag: it.tag,
                    observacion: it.observacion?.trim() || null,
                    notaLibre: it.notaLibre?.trim() || null,
                    realQtyPrincipal: it.realQtyPrincipal ?? null,
                    realQtySecundaria: it.realQtySecundaria ?? null,
                    stockSnapshot: it.stockSnapshot ?? null,
                    discrepancyData: it.discrepancyData ?? null,
                    checkedAt: it.checkedAt ? new Date(it.checkedAt) : now,
                }),
            ),
        });

        return await this.checkRepo.save(check);
    }

    async findAll(filters: {
        depositoId?: string;
        categoryId?: string;
        supplierId?: string;
        itemId?: string;
        status?: string;
        desde?: string;
        hasta?: string;
    }) {
        const query = this.checkRepo.createQueryBuilder('check')
            .leftJoinAndSelect('check.depot', 'depot')
            .leftJoinAndSelect('check.category', 'category')
            .leftJoinAndSelect('check.supplier', 'supplier')
            .leftJoinAndSelect('check.item', 'item');

        if (filters.depositoId) {
            query.andWhere('check.depositoId = :depositoId', { depositoId: filters.depositoId });
        }
        if (filters.categoryId) {
            query.andWhere('check.categoryId = :categoryId', { categoryId: filters.categoryId });
        }
        if (filters.supplierId) {
            query.andWhere('check.supplierId = :supplierId', { supplierId: filters.supplierId });
        }
        if (filters.itemId) {
            query.andWhere('check.itemId = :itemId', { itemId: filters.itemId });
        }
        if (filters.status) {
            query.andWhere('check.status = :status', { status: filters.status });
        }
        if (filters.desde) {
            query.andWhere('check.startedAt >= :desde', { desde: filters.desde });
        }
        if (filters.hasta) {
            query.andWhere('check.startedAt <= :hasta', { hasta: filters.hasta });
        }

        query.orderBy('check.startedAt', 'DESC').take(150);
        return await query.getMany();
    }

    async findOne(id: string) {
        const check = await this.checkRepo.findOne({
            where: { id },
            relations: ['depot', 'category', 'supplier', 'item', 'items'],
        });
        if (!check) throw new NotFoundException(`Check ${id} not found`);

        check.items.sort((a, b) => this.sortAlphanumeric(a.posicionCodigo, b.posicionCodigo));

        return {
            ...check,
            deposito: check.depot,
        };
    }

    async updateItem(checkId: string, itemId: string, data: {
        tag: string;
        observacion?: string | null;
        notaLibre?: string | null;
        realQtyPrincipal?: number | null;
        realQtySecundaria?: number | null;
        discrepancyData?: InventoryCheckDiscrepancy | null;
    }) {
        const check = await this.checkRepo.findOne({ where: { id: checkId } });
        if (!check) throw new NotFoundException(`Check ${checkId} not found`);
        if (check.status !== 'EN_PROGRESO') {
            throw new BadRequestException('No se pueden modificar ítems de un chequeo de inventario que ya fue completado.');
        }

        const item = await this.itemRepo.findOne({ where: { id: itemId, checkId } });
        if (!item) throw new NotFoundException(`Item ${itemId} not found in check ${checkId}`);

        item.tag = data.tag as any;
        if (data.observacion !== undefined) item.observacion = data.observacion?.trim() || null;
        if (data.notaLibre !== undefined) item.notaLibre = data.notaLibre?.trim() || null;
        if (data.realQtyPrincipal !== undefined) item.realQtyPrincipal = data.realQtyPrincipal;
        if (data.realQtySecundaria !== undefined) item.realQtySecundaria = data.realQtySecundaria;
        if (data.discrepancyData !== undefined) item.discrepancyData = data.discrepancyData;
        if (data.tag === 'CORRECTO' || data.tag === 'PENDIENTE') {
            item.discrepancyData = null;
        }
        item.checkedAt = data.tag === 'PENDIENTE' ? null : new Date();

        const saved = await this.itemRepo.save(item);
        await this.syncCheckCounters(checkId);
        return saved;
    }

    async complete(id: string, body?: { titulo?: string | null; observaciones?: string | null }) {
        return await this.dataSource.transaction(async (manager) => {
            const checkRepo = manager.getRepository(InventoryCheckEntity);
            const itemRepo = manager.getRepository(InventoryCheckItemEntity);

            const check = await checkRepo.findOne({
                where: { id },
                relations: ['depot', 'category', 'supplier', 'item'],
            });
            if (!check) throw new NotFoundException(`Check ${id} not found`);
            if (check.status === 'COMPLETADO') {
                return check;
            }

            const items = await itemRepo.find({ where: { checkId: id } });
            const computed = this.computeSummaryFromItems(items);

            // Compact: remove CORRECTO and PENDIENTE items that have no observations/notes
            const idsToPrune = items
                .filter(i => {
                    const hasObs = Boolean(i.observacion && i.observacion.trim().length > 0);
                    const hasNote = Boolean(i.notaLibre && i.notaLibre.trim().length > 0);
                    return (i.tag === 'CORRECTO' || i.tag === 'PENDIENTE') && !hasObs && !hasNote;
                })
                .map(i => i.id);

            if (idsToPrune.length > 0) {
                await itemRepo.delete(idsToPrune);
            }

            if (body?.titulo !== undefined) {
                check.titulo = body.titulo?.trim() || check.titulo;
            }
            if (body?.observaciones !== undefined) {
                check.observaciones = body.observaciones?.trim() || null;
            }

            check.status = 'COMPLETADO';
            check.completedAt = new Date();
            check.totalPositions = computed.total;
            check.checkedPositions = computed.checked;
            check.correctCount = computed.correcto;
            check.toCheckCount = computed.aChequear;
            check.incorrectCount = computed.incorrectoTotal;
            check.pendingCount = computed.pendiente;
            check.completionPct = computed.completionPct;
            check.accuracyPct = computed.accuracyPct;
            check.summaryData = {
                falta: computed.falta,
                sobra: computed.sobra,
                movido: computed.movido,
                cantidadIncorrecta: computed.cantidadIncorrecta,
                incorrecta: computed.incorrecta,
                appliedCount: computed.appliedCount,
                issueBreakdown: computed.issueBreakdown,
                prunedCount: idsToPrune.length,
            };

            return await checkRepo.save(check);
        });
    }

    async applyChanges(checkId: string, user: any, actions: ApplyCheckActionDto[]) {
        const check = await this.checkRepo.findOne({
            where: { id: checkId },
            relations: ['depot'],
        });
        if (!check) throw new NotFoundException(`Check ${checkId} not found`);
        if (!Array.isArray(actions) || actions.length === 0) {
            throw new BadRequestException('Debés seleccionar al menos un cambio para aplicar.');
        }

        const today = new Date().toISOString().slice(0, 10);
        const results: { itemId: string; posicionCodigo?: string; status: 'APPLIED' | 'SKIPPED' | 'ERROR'; message: string }[] = [];

        for (const action of actions) {
            const checkItem = await this.itemRepo.findOne({
                where: { id: action.itemId, checkId },
            });
            if (!checkItem) {
                results.push({ itemId: action.itemId, status: 'ERROR', message: 'Ítem de chequeo no encontrado.' });
                continue;
            }
            if (checkItem.discrepancyData?.applied) {
                results.push({
                    itemId: action.itemId,
                    posicionCodigo: checkItem.posicionCodigo,
                    status: 'SKIPPED',
                    message: 'Este cambio ya había sido aplicado anteriormente.',
                });
                continue;
            }

            try {
                let appliedSummary = '';
                const notaBase = `Chequeo de inventario (${check.depot?.nombre || 'Depósito'}) pos. ${checkItem.posicionCodigo}${action.nota ? ` — ${action.nota}` : ''}`;

                if (action.resolution === 'AJUSTE_SUMA') {
                    const qtyP = Math.abs(Number(action.qtyPrincipal || 0));
                    const qtyS = action.qtySecundaria != null ? Math.abs(Number(action.qtySecundaria)) : null;
                    if (qtyP <= 0 && (qtyS === null || qtyS <= 0)) {
                        throw new BadRequestException('La cantidad a sumar debe ser mayor a cero.');
                    }
                    await this.stockService.adjust({
                        depositoId: check.depositoId,
                        posicionId: checkItem.posicionId,
                        itemId: action.stockItemId,
                        lotId: action.lotId,
                        qtyPrincipal: qtyP,
                        qtySecundaria: qtyS,
                        fecha: today,
                        user,
                        observaciones: `${notaBase} [Sobrante]`,
                    });
                    appliedSummary = `Ajuste +${qtyS != null ? `${qtyS} bultos / ` : ''}${qtyP} kg`;
                } else if (action.resolution === 'AJUSTE_RESTA') {
                    const qtyP = Math.abs(Number(action.qtyPrincipal || 0));
                    const qtyS = action.qtySecundaria != null ? Math.abs(Number(action.qtySecundaria)) : null;
                    if (qtyP <= 0 && (qtyS === null || qtyS <= 0)) {
                        throw new BadRequestException('La cantidad a restar debe ser mayor a cero.');
                    }
                    await this.stockService.adjust({
                        depositoId: check.depositoId,
                        posicionId: checkItem.posicionId,
                        itemId: action.stockItemId,
                        lotId: action.lotId,
                        qtyPrincipal: -qtyP,
                        qtySecundaria: qtyS != null ? -qtyS : null,
                        fecha: today,
                        user,
                        observaciones: `${notaBase} [Faltante]`,
                    });
                    appliedSummary = `Ajuste -${qtyS != null ? `${qtyS} bultos / ` : ''}${qtyP} kg`;
                } else if (action.resolution === 'BAJA_TOTAL') {
                    const bal = await this.stockRepo.findOne({
                        where: {
                            depositoId: check.depositoId,
                            posicionId: checkItem.posicionId,
                            itemId: action.stockItemId,
                            lotId: action.lotId,
                        },
                    });
                    if (!bal || (Number(bal.qtyPrincipal) <= 0 && Number(bal.qtySecundaria ?? 0) <= 0)) {
                        appliedSummary = 'Stock ya estaba en 0';
                    } else {
                        const balP = Number(bal.qtyPrincipal);
                        const balS = bal.qtySecundaria != null ? Number(bal.qtySecundaria) : null;
                        await this.stockService.adjust({
                            depositoId: check.depositoId,
                            posicionId: checkItem.posicionId,
                            itemId: action.stockItemId,
                            lotId: action.lotId,
                            qtyPrincipal: -balP,
                            qtySecundaria: balS != null ? -balS : null,
                            fecha: today,
                            user,
                            observaciones: `${notaBase} [Baja por posición vacía]`,
                        });
                        appliedSummary = `Baja total (-${balS != null ? `${balS} bultos / ` : ''}${balP} kg)`;
                    }
                } else if (action.resolution === 'TRASLADO') {
                    if (!action.targetPositionId) {
                        throw new BadRequestException('Debés seleccionar una posición destino para el traslado.');
                    }
                    if (action.targetPositionId === checkItem.posicionId) {
                        throw new BadRequestException('La posición destino debe ser distinta a la posición actual.');
                    }
                    const targetPos = await this.positionRepo.findOne({
                        where: { id: action.targetPositionId, activo: true },
                    });
                    if (!targetPos) {
                        throw new BadRequestException('La posición destino no existe o está inactiva.');
                    }
                    const qtyP = Math.abs(Number(action.qtyPrincipal || 0));
                    const qtyS = action.qtySecundaria != null ? Math.abs(Number(action.qtySecundaria)) : null;
                    if (qtyP <= 0 && (qtyS === null || qtyS <= 0)) {
                        throw new BadRequestException('La cantidad a trasladar debe ser mayor a cero.');
                    }
                    await this.stockService.bulkMove({
                        items: [{
                            depositoId: targetPos.depositoId,
                            posicionIdOrigen: checkItem.posicionId,
                            posicionIdDestino: targetPos.id,
                            itemId: action.stockItemId,
                            lotId: action.lotId,
                            qtyPrincipal: qtyP,
                            qtySecundaria: qtyS,
                        }],
                        fecha: today,
                        user,
                        observaciones: `${notaBase} [Traslado a ${targetPos.codigo}]`,
                    });
                    appliedSummary = `Traslado ${checkItem.posicionCodigo} → ${targetPos.codigo} (${qtyS != null ? `${qtyS} bultos / ` : ''}${qtyP} kg)`;
                } else {
                    throw new BadRequestException(`Resolución no soportada: ${action.resolution}`);
                }

                checkItem.discrepancyData = {
                    ...(checkItem.discrepancyData || { actionType: 'A_CHEQUEAR' }),
                    targetPositionId: action.targetPositionId ?? checkItem.discrepancyData?.targetPositionId ?? null,
                    applied: true,
                    appliedAt: new Date().toISOString(),
                    appliedByUserId: user?.id || user?.sub || null,
                    appliedSummary,
                };
                await this.itemRepo.save(checkItem);

                results.push({
                    itemId: action.itemId,
                    posicionCodigo: checkItem.posicionCodigo,
                    status: 'APPLIED',
                    message: appliedSummary,
                });
            } catch (err: any) {
                results.push({
                    itemId: action.itemId,
                    posicionCodigo: checkItem.posicionCodigo,
                    status: 'ERROR',
                    message: err?.message || 'Error al aplicar el movimiento.',
                });
            }
        }

        // Update appliedCount inside summaryData if present
        const appliedNow = results.filter(r => r.status === 'APPLIED').length;
        if (appliedNow > 0 && check.summaryData) {
            const totalApplied = await this.itemRepo
                .createQueryBuilder('i')
                .where('i.checkId = :checkId', { checkId })
                .andWhere(`(i."discrepancyData"->>'applied')::boolean = true`)
                .getCount();
            check.summaryData = { ...check.summaryData, appliedCount: totalApplied };
            await this.checkRepo.save(check);
        }

        return {
            appliedCount: appliedNow,
            skippedCount: results.filter(r => r.status === 'SKIPPED').length,
            errorCount: results.filter(r => r.status === 'ERROR').length,
            results,
        };
    }

    async getReport(id: string) {
        const check = await this.findOne(id);
        const liveFromItems = this.computeSummaryFromItems(check.items);

        // If completed & compacted (totalPositions persisted), use persisted totals + live appliedCount
        const usePersisted = check.status === 'COMPLETADO' && check.totalPositions > 0;
        const sd = check.summaryData || {};

        const summary = usePersisted
            ? {
                total: check.totalPositions,
                checked: check.checkedPositions,
                correcto: check.correctCount,
                aChequear: check.toCheckCount,
                incorrectoTotal: check.incorrectCount,
                pendiente: check.pendingCount,
                completionPct: check.completionPct,
                accuracyPct: check.accuracyPct,
                falta: sd.falta ?? liveFromItems.falta,
                sobra: sd.sobra ?? liveFromItems.sobra,
                movido: sd.movido ?? liveFromItems.movido,
                cantidadIncorrecta: sd.cantidadIncorrecta ?? liveFromItems.cantidadIncorrecta,
                incorrecta: sd.incorrecta ?? liveFromItems.incorrecta,
                appliedCount: liveFromItems.appliedCount,
                compacted: Boolean(sd.prunedCount && sd.prunedCount > 0),
            }
            : {
                total: liveFromItems.total,
                checked: liveFromItems.checked,
                correcto: liveFromItems.correcto,
                aChequear: liveFromItems.aChequear,
                incorrectoTotal: liveFromItems.incorrectoTotal,
                pendiente: liveFromItems.pendiente,
                completionPct: liveFromItems.completionPct,
                accuracyPct: liveFromItems.accuracyPct,
                falta: liveFromItems.falta,
                sobra: liveFromItems.sobra,
                movido: liveFromItems.movido,
                cantidadIncorrecta: liveFromItems.cantidadIncorrecta,
                incorrecta: liveFromItems.incorrecta,
                appliedCount: liveFromItems.appliedCount,
                compacted: false,
            };

        return {
            ...check,
            summary,
        };
    }

    async getDashboardAnalytics() {
        // Lightweight query: NEVER joins items / stockSnapshot JSONB into RAM
        const checks = await this.checkRepo.find({
            relations: ['depot', 'category', 'supplier', 'item'],
            order: { startedAt: 'DESC' },
            take: 150,
        });

        // For legacy checks created before v2 (totalPositions === 0), run ONE lightweight SQL GROUP BY
        const legacyIds = checks.filter(c => !c.totalPositions).map(c => c.id);
        const legacyMap = new Map<string, {
            total: number;
            reviewed: number;
            correcto: number;
            aChequear: number;
            incorrecta: number;
            pendiente: number;
        }>();

        if (legacyIds.length > 0) {
            const rawCounts: { checkId: string; tag: string; cnt: string }[] = await this.itemRepo
                .createQueryBuilder('i')
                .select('i.checkId', 'checkId')
                .addSelect('i.tag', 'tag')
                .addSelect('COUNT(*)', 'cnt')
                .where('i.checkId IN (:...ids)', { ids: legacyIds })
                .groupBy('i.checkId')
                .addGroupBy('i.tag')
                .getRawMany();

            for (const row of rawCounts) {
                if (!legacyMap.has(row.checkId)) {
                    legacyMap.set(row.checkId, { total: 0, reviewed: 0, correcto: 0, aChequear: 0, incorrecta: 0, pendiente: 0 });
                }
                const entry = legacyMap.get(row.checkId)!;
                const count = Number(row.cnt || 0);
                entry.total += count;
                if (row.tag === 'PENDIENTE') {
                    entry.pendiente += count;
                } else {
                    entry.reviewed += count;
                    if (row.tag === 'CORRECTO') entry.correcto += count;
                    else if (row.tag === 'A_CHEQUEAR') entry.aChequear += count;
                    else if (INCORRECT_TAGS.has(row.tag)) entry.incorrecta += count;
                }
            }
        }

        const totalChecks = checks.length;
        const completedChecks = checks.filter(c => c.status === 'COMPLETADO').length;

        let totalDurationMs = 0;
        let completedWithDurationCount = 0;
        const issueBreakdown: Record<string, number> = {};

        const checkSummaries = checks.map(c => {
            let total = c.totalPositions;
            let reviewed = c.checkedPositions;
            let correcto = c.correctCount;
            let aChequear = c.toCheckCount;
            let incorrecta = c.incorrectCount;
            let pendiente = c.pendingCount;
            let accuracyPct = c.accuracyPct;
            let completionPct = c.completionPct;

            if (!total && legacyMap.has(c.id)) {
                const leg = legacyMap.get(c.id)!;
                total = leg.total;
                reviewed = leg.reviewed;
                correcto = leg.correcto;
                aChequear = leg.aChequear;
                incorrecta = leg.incorrecta;
                pendiente = leg.pendiente;
                accuracyPct = reviewed > 0 ? Math.round((correcto / reviewed) * 100) : 0;
                completionPct = total > 0 ? Math.round((reviewed / total) * 100) : 0;
            }

            if (c.summaryData?.issueBreakdown && typeof c.summaryData.issueBreakdown === 'object') {
                for (const [k, v] of Object.entries(c.summaryData.issueBreakdown)) {
                    issueBreakdown[k] = (issueBreakdown[k] || 0) + Number(v || 0);
                }
            }

            let durationMinutes: number | null = null;
            if (c.startedAt && c.completedAt) {
                const start = new Date(c.startedAt).getTime();
                const end = new Date(c.completedAt).getTime();
                const diffMs = end - start;
                if (diffMs > 0) {
                    durationMinutes = Math.round(diffMs / 60000);
                    totalDurationMs += diffMs;
                    completedWithDurationCount++;
                }
            }

            const scopeParts: string[] = [];
            if (c.category?.nombre) scopeParts.push(`Cat: ${c.category.nombre}`);
            if (c.supplier?.name) scopeParts.push(`Prov: ${c.supplier.name}`);
            if (c.item?.descripcion || c.item?.codigoInterno) {
                scopeParts.push(`Mat: ${c.item.descripcion || c.item.codigoInterno}`);
            }

            return {
                id: c.id,
                titulo: c.titulo || (scopeParts.length > 0 ? scopeParts.join(' · ') : 'Depósito completo'),
                depositoId: c.depositoId,
                depositoNombre: c.depot?.nombre || 'Depósito',
                scopeBadges: scopeParts,
                status: c.status,
                startedAt: c.startedAt,
                completedAt: c.completedAt,
                durationMinutes,
                observaciones: c.observaciones || null,
                stats: {
                    total,
                    reviewed,
                    correcto,
                    aChequear,
                    incorrecta,
                    pendiente,
                    accuracyPct,
                    completionPct,
                },
            };
        });

        const avgDurationMinutes = completedWithDurationCount > 0
            ? Math.round((totalDurationMs / completedWithDurationCount) / 60000)
            : 0;

        const withReviewed = checkSummaries.filter(c => c.stats.reviewed > 0);
        const globalAccuracyPct = withReviewed.length > 0
            ? Math.round(withReviewed.reduce((acc, c) => acc + c.stats.accuracyPct, 0) / withReviewed.length)
            : 0;

        const withTotal = checkSummaries.filter(c => c.stats.total > 0);
        const globalCompletionPct = withTotal.length > 0
            ? Math.round(withTotal.reduce((acc, c) => acc + c.stats.completionPct, 0) / withTotal.length)
            : 0;

        return {
            summaryMetrics: {
                totalChecks,
                completedChecks,
                avgDurationMinutes,
                globalAccuracyPct,
                globalCompletionPct,
                lastCheckAt: checks[0]?.startedAt || null,
            },
            issueBreakdown,
            history: checkSummaries,
        };
    }
}
