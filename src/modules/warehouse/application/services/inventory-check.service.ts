import { Injectable, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, IsNull } from 'typeorm';
import { InventoryCheckEntity, InventoryCheckItemEntity, InventoryCheckDiscrepancy } from '../../infrastructure/persistence/entities/inventory-check.entity';
import { PositionEntity } from '../../infrastructure/persistence/entities/depot.entity';
import { StockBalanceEntity } from '../../infrastructure/persistence/entities/stock-balance.entity';
import { StockService } from './stock.service';

export interface CreateInventoryCheckFilters {
    categoryId?: string;
    supplierId?: string;
    itemId?: string;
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

    async create(
        depositoId: string,
        userId: string,
        filters: CreateInventoryCheckFilters = {},
        forceClosePrevious = false,
    ) {
        const categoryId = filters?.categoryId || undefined;
        const supplierId = filters?.supplierId || undefined;
        const itemId = filters?.itemId || undefined;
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
            activeCheck.status = 'COMPLETADO';
            activeCheck.completedAt = new Date();
            await this.checkRepo.save(activeCheck);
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
            // ONLY the positions that currently have stock matching the filters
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
            // Full depot check: all active positions in the depot
            const positions = await this.positionRepo.find({
                where: { depositoId, activo: true }
            });
            positionsToCheck = positions.map(pos => ({
                id: pos.id,
                codigo: pos.codigo,
                stocks: stockByPosition.get(pos.id)?.stocks || []
            }));
        }

        // Sort positions alphanumeric
        positionsToCheck.sort((a, b) => this.sortAlphanumeric(a.codigo, b.codigo));

        // 3. Create Check and Items
        const check = this.checkRepo.create({
            depositoId,
            categoryId: categoryId || null,
            supplierId: supplierId || null,
            itemId: itemId || null,
            userId,
            status: 'EN_PROGRESO',
            items: positionsToCheck.map(pos => {
                return this.itemRepo.create({
                    posicionId: pos.id,
                    posicionCodigo: pos.codigo,
                    tag: 'PENDIENTE',
                    stockSnapshot: pos.stocks,
                });
            })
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

        query.orderBy('check.startedAt', 'DESC');
        return await query.getMany();
    }

    async findOne(id: string) {
        const check = await this.checkRepo.findOne({
            where: { id },
            relations: ['depot', 'category', 'supplier', 'item', 'items', 'items.posicion']
        });
        if (!check) throw new NotFoundException(`Check ${id} not found`);

        // Sort items by position codigo using the same logic
        check.items.sort((a, b) => this.sortAlphanumeric(a.posicionCodigo, b.posicionCodigo));

        // Return with depot aliased as deposito for frontend compatibility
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
        if (data.observacion !== undefined) item.observacion = data.observacion;
        if (data.notaLibre !== undefined) item.notaLibre = data.notaLibre;
        if (data.realQtyPrincipal !== undefined) item.realQtyPrincipal = data.realQtyPrincipal;
        if (data.realQtySecundaria !== undefined) item.realQtySecundaria = data.realQtySecundaria;
        if (data.discrepancyData !== undefined) item.discrepancyData = data.discrepancyData;
        if (data.tag === 'CORRECTO' || data.tag === 'PENDIENTE') {
            item.discrepancyData = null;
        }
        item.checkedAt = new Date();

        return await this.itemRepo.save(item);
    }

    async complete(id: string) {
        const check = await this.checkRepo.findOne({ where: { id } });
        if (!check) throw new NotFoundException(`Check ${id} not found`);
        if (check.status === 'COMPLETADO') {
            return check;
        }

        check.status = 'COMPLETADO';
        check.completedAt = new Date();

        return await this.checkRepo.save(check);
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

        return {
            appliedCount: results.filter(r => r.status === 'APPLIED').length,
            skippedCount: results.filter(r => r.status === 'SKIPPED').length,
            errorCount: results.filter(r => r.status === 'ERROR').length,
            results,
        };
    }

    async getReport(id: string) {
        const check = await this.findOne(id);

        const total = check.items.length;
        const correcto = check.items.filter(i => i.tag === 'CORRECTO').length;
        const falta = check.items.filter(i => i.tag === 'FALTA').length;
        const sobra = check.items.filter(i => i.tag === 'SOBRA').length;
        const movido = check.items.filter(i => i.tag === 'MOVIDO').length;
        const cantidadIncorrecta = check.items.filter(i => i.tag === 'CANTIDAD_INCORRECTA').length;
        const aChequear = check.items.filter(i => i.tag === 'A_CHEQUEAR').length;
        const incorrecta = check.items.filter(i => i.tag === 'POSICION_INCORRECTA').length;
        const pendiente = check.items.filter(i => i.tag === 'PENDIENTE').length;
        const appliedCount = check.items.filter(i => i.discrepancyData?.applied).length;

        return {
            ...check,
            summary: {
                total,
                correcto,
                falta,
                sobra,
                movido,
                cantidadIncorrecta,
                aChequear,
                incorrecta,
                pendiente,
                appliedCount,
            },
        };
    }

    async getDashboardAnalytics() {
        const checks = await this.checkRepo.find({
            relations: ['depot', 'items'],
            order: { startedAt: 'DESC' },
        });

        const totalChecks = checks.length;
        const completedChecks = checks.filter(c => c.status === 'COMPLETADO').length;

        // Calculate average duration in minutes for completed checks
        let totalDurationMs = 0;
        let completedWithDurationCount = 0;

        const checkSummaries = checks.map(c => {
            const total = c.items?.length || 0;
            const reviewed = c.items?.filter(i => i.tag !== 'PENDIENTE').length || 0;
            const correcto = c.items?.filter(i => i.tag === 'CORRECTO').length || 0;
            const aChequear = c.items?.filter(i => i.tag === 'A_CHEQUEAR').length || 0;
            const incorrecta = c.items?.filter(i => i.tag === 'POSICION_INCORRECTA').length || 0;
            const pendiente = total - reviewed;

            const accuracyPct = reviewed > 0 ? Math.round((correcto / reviewed) * 100) : 0;
            const completionPct = total > 0 ? Math.round((reviewed / total) * 100) : 0;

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

            return {
                id: c.id,
                depositoNombre: c.depot?.nombre || 'Depósito',
                status: c.status,
                startedAt: c.startedAt,
                completedAt: c.completedAt,
                durationMinutes,
                stats: {
                    total,
                    reviewed,
                    correcto,
                    aChequear,
                    incorrecta,
                    pendiente,
                    accuracyPct,
                    completionPct,
                }
            };
        });

        const avgDurationMinutes = completedWithDurationCount > 0
            ? Math.round((totalDurationMs / completedWithDurationCount) / 60000)
            : 0;

        const globalAccuracyPct = checkSummaries.length > 0
            ? Math.round(checkSummaries.reduce((acc, c) => acc + c.stats.accuracyPct, 0) / checkSummaries.length)
            : 0;

        const globalCompletionPct = checkSummaries.length > 0
            ? Math.round(checkSummaries.reduce((acc, c) => acc + c.stats.completionPct, 0) / checkSummaries.length)
            : 0;

        // Top recurring issue types across all checks
        const issueBreakdown: Record<string, number> = {};
        checks.forEach(c => {
            c.items?.forEach(item => {
                if (item.observacion) {
                    issueBreakdown[item.observacion] = (issueBreakdown[item.observacion] || 0) + 1;
                }
            });
        });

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

