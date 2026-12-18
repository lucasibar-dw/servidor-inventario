import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, EntityManager, In, IsNull, Not } from 'typeorm';
import { randomUUID } from 'crypto';
import { DocumentoEntity, TipoDocumento, DocumentoStatus } from '../../infrastructure/persistence/entities/documento.entity';
import { MovimientoEntity, TipoMovimiento, MovimientoStatus } from '../../infrastructure/persistence/entities/movimiento.entity';
import { BatchEntity, BatchInspectionStatus, BatchQualityStatus } from '../../infrastructure/persistence/entities/batch.entity';
import { PositionEntity } from '../../infrastructure/persistence/entities/depot.entity';
import { StockBalanceEntity } from '../../infrastructure/persistence/entities/stock-balance.entity';
import { ItemsService } from '../../../config/application/services/items.service';
import { PartnersService } from '../../../config/application/services/partners.service';
import { PartnerType } from '../../../config/infrastructure/persistence/entities/partner.entity';
import { MovimientosService } from './movimientos.service';
import { TasksService } from './tasks.service';
import { TaskType, TaskStatus } from '../../domain/entities/task.entity';
import { TaskPersistenceEntity } from '../../infrastructure/persistence/entities/task.entity';

import { SystemConfigService } from '../../../config/application/services/system-config.service';

export interface RemitoEntradaLineDto {
    itemId?: string;
    codigoInterno?: string;
    descripcion?: string;
    categoria?: string;
    unidadPrincipal?: string;
    trackLot?: boolean;
    lotNumber?: string;
    expirationDate?: string;
    productionDate?: string;
    posicionId?: string;
    qtyPrincipal: number;
    qtySecundaria?: number;
}

export class CreateRemitoEntradaDto {
    numero?: string;
    documentoNumero?: string;
    fecha: string;
    supplierId?: string;
    supplierName?: string;
    supplierTaxId?: string;
    taxId?: string;
    depotId?: string;
    depositoId?: string;
    userId?: string;
    observaciones?: string;
    lines: RemitoEntradaLineDto[];
}

export interface EditRemitoEntradaLineDto {
    movementId: string;
    lotNumber?: string;
    qtyPrincipal?: number;
    qtySecundaria?: number | null;
    observaciones?: string | null;
}

export interface UpdateRemitoEntradaDto {
    numero?: string;
    fecha?: string;
    supplierId?: string;
    observaciones?: string | null;
    lines?: EditRemitoEntradaLineDto[];
    newLines?: RemitoEntradaLineDto[];
}

export interface SplitLotAllocationDto {
    lotNumber: string;
    qtyPrincipal: number;
    qtySecundaria?: number | null;
    posicionId?: string;
    expirationDate?: string | null;
    productionDate?: string | null;
}

export interface SplitRemitoLineLotDto {
    allocations: SplitLotAllocationDto[];
    reassignConsumptions?: {
        movementId: string;
        lotNumber: string;
    }[];
    observaciones?: string;
}

export interface CancelRemitoEntradaOptions {
    fromCurrentPositions?: boolean;
    keepConsumptions?: boolean;
    userId?: string | null;
}

const EPS = 0.005;
const round3 = (n: number) => Math.round((Number(n) || 0) * 1000) / 1000;

@Injectable()
export class RemitoEntradaService {
    constructor(
        @InjectRepository(DocumentoEntity)
        private readonly docRepo: Repository<DocumentoEntity>,
        @InjectRepository(MovimientoEntity)
        private readonly movRepo: Repository<MovimientoEntity>,
        @InjectRepository(BatchEntity)
        private readonly batchRepo: Repository<BatchEntity>,
        @InjectRepository(PositionEntity)
        private readonly positionRepo: Repository<PositionEntity>,
        @InjectRepository(StockBalanceEntity)
        private readonly stockRepo: Repository<StockBalanceEntity>,
        private readonly itemsService: ItemsService,
        private readonly partnersService: PartnersService,
        private readonly movimientosService: MovimientosService,
        private readonly tasksService: TasksService,
        private readonly systemConfigService: SystemConfigService,
        private readonly dataSource: DataSource,
    ) { }

    async findAll(limit?: number): Promise<any[]> {
        const take = Math.min(1000, Math.max(1, Number(limit) || 300));
        return this.docRepo.find({
            where: { tipo: TipoDocumento.REMITO_ENTRADA },
            relations: [
                'partner', 'deposito', 'user', 'lines', 'lines.item', 'lines.item.category',
                'lines.item.supplier', 'lines.batch', 'lines.batch.supplier', 'lines.posicion', 'lines.posicion.depot',
            ],
            order: { fecha: 'DESC', createdAt: 'DESC', lines: { createdAt: 'DESC' } },
            take,
        });
    }

    async findOne(id: string): Promise<any> {
        const doc = await this.docRepo.findOne({
            where: { id },
            relations: ['partner', 'deposito', 'user']
        });
        if (!doc) throw new NotFoundException(`Remito de entrada ${id} no encontrado`);

        const lines = await this.movRepo.find({
            where: { documentoId: id, tipo: TipoMovimiento.REMITO_ENTRADA },
            relations: ['item', 'item.category', 'item.supplier', 'batch', 'batch.supplier', 'posicion', 'posicion.depot'],
            order: { createdAt: 'ASC' },
        });

        return { ...doc, lines };
    }

    async create(dto: CreateRemitoEntradaDto): Promise<any> {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dto.fecha ?? '')) throw new BadRequestException('La fecha del remito debe tener formato AAAA-MM-DD.');
        if (!Array.isArray(dto.lines) || dto.lines.length === 0) throw new BadRequestException('El remito debe contener al menos una línea.');
        if (dto.lines.some((line) => !Number.isFinite(Number(line.qtyPrincipal)) || Number(line.qtyPrincipal) <= 0)) {
            throw new BadRequestException('Todas las cantidades principales deben ser mayores a cero.');
        }
        const resultId = await this.dataSource.transaction(async (manager: EntityManager) => {
            // 1. Resolver Proveedor
            let partnerId = dto.supplierId;
            const effectiveTaxId = dto.supplierTaxId || dto.taxId;
            if (!partnerId && dto.supplierName) {
                const supplier = await this.partnersService.upsertByName({
                    name: dto.supplierName,
                    type: PartnerType.SUPPLIER,
                    taxId: effectiveTaxId,
                });
                partnerId = supplier.id;
            }
            if (!partnerId) throw new BadRequestException('Se requiere proveedor');

            // 1.2 Resolver Depósito y Número
            const effectiveDepotId = dto.depotId || dto.depositoId;
            const rawNumero = (dto.numero || dto.documentoNumero)?.trim();
            const numero = rawNumero && rawNumero.length > 0 ? rawNumero : `RE-${Date.now()}`;

            // 1.5 Verificar que no exista un remito activo con el mismo número para este proveedor
            const existingDoc = await manager.findOne(DocumentoEntity, {
                where: { 
                    tipo: TipoDocumento.REMITO_ENTRADA, 
                    partnerId, 
                    numero, 
                    status: DocumentoStatus.ACTIVO 
                }
            });
            if (existingDoc) {
                throw new BadRequestException(`Ya existe un remito de entrada activo con el número "${numero}" para este proveedor.`);
            }

            // 2. Crear Cabecera del Documento
            const documento = manager.create(DocumentoEntity, {
                tipo: TipoDocumento.REMITO_ENTRADA,
                numero,
                fecha: dto.fecha,
                partnerId,
                depositoId: effectiveDepotId,
                userId: dto.userId ?? null,
                observaciones: dto.observaciones ?? null,
                status: DocumentoStatus.ACTIVO,
            });
            const savedDoc = await manager.save(DocumentoEntity, documento);

            const isQuarantine = await this.systemConfigService.isQuarantineEnabled();

            // 3. Procesar Líneas (como Movimientos)
            for (const line of dto.lines) {
                // Resolver Item
                let itemId = line.itemId;
                if (!itemId && line.codigoInterno) {
                    const item = await this.itemsService.upsertByCode({
                        codigoInterno: line.codigoInterno,
                        descripcion: line.descripcion ?? line.codigoInterno,
                        categoria: line.categoria ?? 'GENERAL',
                        unidadPrincipal: line.unidadPrincipal ?? 'KG',
                        trackLot: line.trackLot ?? false,
                    });
                    itemId = item.id;
                }
                if (!itemId) throw new BadRequestException('Cada línea debe tener itemId o codigoInterno');

                // Resolver Lote
                const lotNumber = line.lotNumber?.trim() || `AUTO-${numero}-${itemId.slice(0, 8)}`;
                let batch = await manager.findOneBy(BatchEntity, { itemId, lotNumber });
                if (!batch) {
                    batch = manager.create(BatchEntity, {
                        itemId,
                        lotNumber,
                        supplierId: partnerId,
                        expirationDate: line.expirationDate ? new Date(line.expirationDate) as any : null,
                        productionDate: line.productionDate ? new Date(line.productionDate) as any : null,
                        qualityStatus: isQuarantine ? BatchQualityStatus.QUARANTINE : BatchQualityStatus.RELEASED,
                        inspectionStatus: BatchInspectionStatus.SIN_TESTEAR,
                        qualityTestedAt: null,
                        qualityTestedBy: null,
                    });
                    batch = await manager.save(BatchEntity, batch);
                }
                const lotId = batch.id;
                let effectivePosicionId = line.posicionId;
                if (effectivePosicionId && effectivePosicionId.toUpperCase() === 'ENTRADA') {
                    // Si vino la palabra ENTRADA en lugar de un UUID, buscar o crear la posición ENTRADA del depósito
                    effectivePosicionId = undefined;
                }

                if (!effectivePosicionId && effectiveDepotId) {
                    // Buscar posicion ENTRADA de forma case-insensitive
                    const allPos = await manager.find(PositionEntity, { where: { depositoId: effectiveDepotId } });
                    let pos = allPos.find(p => p.codigo.toUpperCase() === 'ENTRADA');

                    if (pos) {
                        effectivePosicionId = pos.id;
                    } else {
                        // Crear posición de ENTRADA si no existe por alguna razón
                        const newPos = manager.create(PositionEntity, {
                            id: randomUUID(),
                            depositoId: effectiveDepotId,
                            codigo: 'ENTRADA',
                            categoria: 'INPUT',
                            meta: { system: true, description: 'Auto-generada en remito' }
                        });
                        await manager.save(PositionEntity, newPos);
                        effectivePosicionId = newPos.id;
                    }
                }

                if (!effectivePosicionId) {
                    throw new BadRequestException('No se pudo determinar la posición de destino para el item.');
                }

                if (effectivePosicionId) {
                    const pos = await manager.findOneBy(PositionEntity, { id: effectivePosicionId });
                    if (!pos) throw new BadRequestException(`Posición ${effectivePosicionId} no encontrada`);

                    // Registro del Movimiento (Línea de stock)
                    const savedMov = await this.movimientosService.registrar({
                        tipo: TipoMovimiento.REMITO_ENTRADA,
                        depositoId: pos.depositoId,
                        posicionId: effectivePosicionId,
                        itemId,
                        lotId,
                        supplierId: partnerId,
                        qtyPrincipal: Number(line.qtyPrincipal),
                        qtySecundaria: line.qtySecundaria != null ? Number(line.qtySecundaria) : null,
                        documentoId: savedDoc.id,
                        documentoNumero: numero,
                        fecha: dto.fecha,
                        userId: dto.userId ?? null,
                    }, manager);

                    // Lógica de Tareas (Putaway)
                    if (pos.codigo.toUpperCase().includes('ENTRADA')) {
                        try {
                            const targetPosId = await this.tasksService.suggestPosition(itemId, line.categoria || 'GENERAL', pos.depositoId);
                            if (targetPosId) {
                                const task = manager.create(TaskPersistenceEntity, {
                                    id: randomUUID(),
                                    type: TaskType.PUTAWAY,
                                    depositoId: pos.depositoId,
                                    itemId,
                                    batchId: lotId,
                                    sourcePositionId: effectivePosicionId,
                                    targetPositionId: targetPosId,
                                    qty: Number(line.qtyPrincipal),
                                    status: TaskStatus.PENDING,
                                    priority: 2,
                                });
                                await manager.save(TaskPersistenceEntity, task);
                            }
                        } catch (taskErr: any) {
                            // Si la tabla de tareas aún no tiene todas las columnas en la BD, no bloquear el guardado del remito
                            console.warn('No se pudo registrar la tarea automática de Putaway:', taskErr?.message);
                        }
                    }
                }
            }
            return savedDoc.id;
        });

        return this.findOne(resultId);
    }

    async getImpact(id: string): Promise<any> {
        const doc = await this.docRepo.findOne({
            where: { id, tipo: TipoDocumento.REMITO_ENTRADA },
            relations: ['partner', 'deposito', 'user'],
        });
        if (!doc) throw new NotFoundException(`Remito de entrada ${id} no encontrado`);

        const activeLines = await this.movRepo.find({
            where: {
                documentoId: id,
                tipo: TipoMovimiento.REMITO_ENTRADA,
                status: MovimientoStatus.ACTIVO,
            },
            relations: ['item', 'item.category', 'batch', 'batch.supplier', 'posicion', 'posicion.depot'],
            order: { createdAt: 'ASC' },
        });

        const itemIds = Array.from(new Set(activeLines.map((l) => l.itemId)));
        const lotIds = Array.from(new Set(activeLines.map((l) => l.lotId).filter((x): x is string => Boolean(x))));

        const allBalances = itemIds.length > 0
            ? await this.stockRepo.find({
                where: { itemId: In(itemIds) },
                relations: ['posicion', 'posicion.depot', 'batch'],
            })
            : [];

        const outgoingTypes = [TipoMovimiento.REMITO_SALIDA, TipoMovimiento.ENTREGA_PRODUCCION];
        const allOutgoing = lotIds.length > 0
            ? await this.movRepo.find({
                where: {
                    itemId: In(itemIds),
                    lotId: In(lotIds),
                    tipo: In(outgoingTypes),
                    status: MovimientoStatus.ACTIVO,
                },
                relations: ['posicion', 'documento', 'documento.partner'],
                order: { fecha: 'DESC', createdAt: 'DESC' },
            })
            : [];

        const balancesByKey = new Map<string, StockBalanceEntity[]>();
        for (const bal of allBalances) {
            if (Number(bal.qtyPrincipal || 0) <= EPS) continue;
            const key = `${bal.itemId}::${bal.lotId ?? 'SIN_LOTE'}`;
            const list = balancesByKey.get(key) || [];
            list.push(bal);
            balancesByKey.set(key, list);
        }

        const outgoingByKey = new Map<string, MovimientoEntity[]>();
        for (const out of allOutgoing) {
            const key = `${out.itemId}::${out.lotId ?? 'SIN_LOTE'}`;
            const list = outgoingByKey.get(key) || [];
            list.push(out);
            outgoingByKey.set(key, list);
        }

        let totalIngresadoPrincipal = 0;
        let totalIngresadoSecundaria = 0;
        let totalEnStockPrincipal = 0;
        let totalEnStockSecundaria = 0;
        let totalRetirablePrincipal = 0;
        let totalRetirableSecundaria = 0;
        let totalConsumidoPrincipal = 0;
        let totalConsumidoSecundaria = 0;
        let hasReubicaciones = false;
        let hasConsumos = false;
        let canCancelStrict = true;

        const seenConsumoIds = new Set<string>();
        const allConsumosSummary: any[] = [];

        const linesImpact = activeLines.map((line) => {
            const key = `${line.itemId}::${line.lotId ?? 'SIN_LOTE'}`;
            const qtyIngresadaPrincipal = round3(Number(line.qtyPrincipal || 0));
            const qtyIngresadaSecundaria = line.qtySecundaria != null ? round3(Number(line.qtySecundaria)) : 0;

            const balances = (balancesByKey.get(key) || []).sort((a, b) => {
                if (a.posicionId === line.posicionId && b.posicionId !== line.posicionId) return -1;
                if (b.posicionId === line.posicionId && a.posicionId !== line.posicionId) return 1;
                return Number(b.qtyPrincipal) - Number(a.qtyPrincipal);
            });

            const stockActualTotalPrincipal = round3(balances.reduce((acc, b) => acc + Number(b.qtyPrincipal || 0), 0));
            const stockActualTotalSecundaria = round3(balances.reduce((acc, b) => acc + Number(b.qtySecundaria || 0), 0));
            const stockRetirablePrincipal = round3(Math.min(stockActualTotalPrincipal, qtyIngresadaPrincipal));
            const stockRetirableSecundaria = round3(Math.min(stockActualTotalSecundaria, qtyIngresadaSecundaria));

            const origBalance = balances.find((b) => b.posicionId === line.posicionId);
            const stockEnPosicionOriginalPrincipal = round3(Number(origBalance?.qtyPrincipal || 0));
            const stockEnPosicionOriginalSecundaria = round3(Number(origBalance?.qtySecundaria || 0));

            const consumosRaw = outgoingByKey.get(key) || [];
            const lineConsumidoPrincipal = round3(consumosRaw.reduce((acc, c) => acc + Number(c.qtyPrincipal || 0), 0));
            const lineConsumidoSecundaria = round3(consumosRaw.reduce((acc, c) => acc + Number(c.qtySecundaria || 0), 0));

            const deficitPrincipal = round3(Math.max(0, qtyIngresadaPrincipal - stockActualTotalPrincipal));
            const effectiveConsumed = Math.max(lineConsumidoPrincipal, deficitPrincipal);

            if (stockEnPosicionOriginalPrincipal + EPS < qtyIngresadaPrincipal || stockEnPosicionOriginalSecundaria + EPS < qtyIngresadaSecundaria) {
                canCancelStrict = false;
            }
            if (balances.some((b) => b.posicionId !== line.posicionId)) {
                hasReubicaciones = true;
            }
            if (consumosRaw.length > 0 || deficitPrincipal > EPS) {
                hasConsumos = true;
            }

            let estado: 'INTACTO' | 'REUBICADO' | 'CONSUMO_PARCIAL' | 'CONSUMO_TOTAL' = 'INTACTO';
            if (stockActualTotalPrincipal <= EPS) {
                estado = 'CONSUMO_TOTAL';
            } else if (consumosRaw.length > 0 || deficitPrincipal > EPS) {
                estado = 'CONSUMO_PARCIAL';
            } else if (stockEnPosicionOriginalPrincipal + EPS < qtyIngresadaPrincipal) {
                estado = 'REUBICADO';
            }

            totalIngresadoPrincipal = round3(totalIngresadoPrincipal + qtyIngresadaPrincipal);
            totalIngresadoSecundaria = round3(totalIngresadoSecundaria + qtyIngresadaSecundaria);
            totalEnStockPrincipal = round3(totalEnStockPrincipal + stockActualTotalPrincipal);
            totalEnStockSecundaria = round3(totalEnStockSecundaria + stockActualTotalSecundaria);
            totalRetirablePrincipal = round3(totalRetirablePrincipal + stockRetirablePrincipal);
            totalRetirableSecundaria = round3(totalRetirableSecundaria + stockRetirableSecundaria);

            const consumos = consumosRaw.map((c) => {
                const itemSummary = {
                    movementId: c.id,
                    tipo: c.tipo,
                    documentoId: c.documentoId,
                    documentoNumero: c.documentoNumero || c.documento?.numero || 'S/N',
                    fecha: c.fecha,
                    qtyPrincipal: round3(Number(c.qtyPrincipal || 0)),
                    qtySecundaria: c.qtySecundaria != null ? round3(Number(c.qtySecundaria)) : null,
                    posicionCodigo: c.posicion?.codigo || '—',
                    partnerName: c.documento?.partner?.name || null,
                    itemDescripcion: line.item?.descripcion || line.item?.codigoInterno || '',
                    lotNumber: line.batch?.lotNumber || '',
                };
                if (!seenConsumoIds.has(c.id)) {
                    seenConsumoIds.add(c.id);
                    allConsumosSummary.push(itemSummary);
                    totalConsumidoPrincipal = round3(totalConsumidoPrincipal + itemSummary.qtyPrincipal);
                    totalConsumidoSecundaria = round3(totalConsumidoSecundaria + Number(itemSummary.qtySecundaria || 0));
                }
                return itemSummary;
            });

            return {
                movementId: line.id,
                itemId: line.itemId,
                codigoInterno: line.item?.codigoInterno || '',
                descripcion: line.item?.descripcion || '',
                unidadPrincipal: line.item?.unidadPrincipal || 'KG',
                kilosPorCaja: line.item?.kilosPorCaja != null ? Number(line.item.kilosPorCaja) : null,
                lotId: line.lotId,
                lotNumber: line.batch?.lotNumber || '',
                expirationDate: line.batch?.expirationDate || null,
                productionDate: line.batch?.productionDate || null,
                posicionIngresoId: line.posicionId,
                posicionIngresoCodigo: line.posicion?.codigo || 'ENTRADA',
                observaciones: line.observaciones,
                qtyIngresadaPrincipal,
                qtyIngresadaSecundaria,
                stockEnPosicionOriginalPrincipal,
                stockActualTotalPrincipal,
                stockActualTotalSecundaria,
                stockRetirablePrincipal,
                stockRetirableSecundaria,
                totalConsumidoPrincipal: effectiveConsumed,
                totalConsumidoSecundaria: lineConsumidoSecundaria,
                estado,
                posicionesActuales: balances.map((b) => ({
                    depositoId: b.depositoId,
                    depositoNombre: b.posicion?.depot?.nombre || 'Depósito',
                    posicionId: b.posicionId,
                    posicionCodigo: b.posicion?.codigo || '—',
                    qtyPrincipal: round3(Number(b.qtyPrincipal || 0)),
                    qtySecundaria: b.qtySecundaria != null ? round3(Number(b.qtySecundaria)) : 0,
                })),
                consumos,
            };
        });

        const deficitGlobal = round3(Math.max(0, totalIngresadoPrincipal - totalRetirablePrincipal));

        return {
            remito: {
                id: doc.id,
                numero: doc.numero,
                fecha: doc.fecha,
                status: doc.status,
                partnerId: doc.partnerId,
                partnerName: doc.partner?.name || '—',
                depositoId: doc.depositoId,
                depositoNombre: doc.deposito?.nombre || 'General',
                observaciones: doc.observaciones,
            },
            totalIngresadoPrincipal,
            totalIngresadoSecundaria,
            totalEnStockPrincipal,
            totalEnStockSecundaria,
            totalRetirablePrincipal,
            totalRetirableSecundaria,
            totalConsumidoPrincipal: Math.max(totalConsumidoPrincipal, deficitGlobal),
            totalConsumidoSecundaria,
            hasReubicaciones,
            hasConsumos,
            canCancelStrict,
            consumos: allConsumosSummary,
            lines: linesImpact,
        };
    }

    /**
     * Edita cabecera, líneas existentes (lote, cantidades, observaciones) y/o agrega nuevas líneas
     * manteniendo consistencia de stock_balance, trazabilidad y sin tocar consumos.
     */
    async update(id: string, dto: UpdateRemitoEntradaDto, userId?: string | null): Promise<any> {
        const today = new Date().toISOString().split('T')[0];

        await this.dataSource.transaction(async (manager: EntityManager) => {
            const doc = await manager.findOne(DocumentoEntity, {
                where: { id, tipo: TipoDocumento.REMITO_ENTRADA },
                lock: { mode: 'pessimistic_write' },
            });
            if (!doc) throw new NotFoundException(`Remito de entrada ${id} no encontrado`);
            if (doc.status === DocumentoStatus.ANULADO) {
                throw new BadRequestException('No se puede editar un remito anulado.');
            }

            // 1. Validar y actualizar cabecera
            const nextNumero = dto.numero !== undefined ? dto.numero.trim() : doc.numero;
            if (!nextNumero) throw new BadRequestException('El número de remito no puede estar vacío.');

            const nextFecha = dto.fecha !== undefined ? dto.fecha.trim() : doc.fecha;
            if (!/^\d{4}-\d{2}-\d{2}$/.test(nextFecha)) {
                throw new BadRequestException('La fecha del remito debe tener formato AAAA-MM-DD.');
            }

            const nextPartnerId = dto.supplierId !== undefined ? dto.supplierId : doc.partnerId;
            if (!nextPartnerId) throw new BadRequestException('Se requiere un proveedor válido.');

            if (nextNumero !== doc.numero || nextPartnerId !== doc.partnerId) {
                const duplicate = await manager.findOne(DocumentoEntity, {
                    where: {
                        id: Not(doc.id),
                        tipo: TipoDocumento.REMITO_ENTRADA,
                        partnerId: nextPartnerId,
                        numero: nextNumero,
                        status: DocumentoStatus.ACTIVO,
                    },
                });
                if (duplicate) {
                    throw new BadRequestException(`Ya existe otro remito de entrada activo con el número "${nextNumero}" para este proveedor.`);
                }
            }

            const headerChanged =
                nextNumero !== doc.numero ||
                nextFecha !== doc.fecha ||
                nextPartnerId !== doc.partnerId ||
                dto.observaciones !== undefined;

            if (headerChanged) {
                const numeroChanged = nextNumero !== doc.numero;
                const fechaChanged = nextFecha !== doc.fecha;

                doc.numero = nextNumero;
                doc.fecha = nextFecha;
                doc.partnerId = nextPartnerId;
                if (dto.observaciones !== undefined) {
                    doc.observaciones = dto.observaciones?.trim() || null;
                }
                await manager.save(DocumentoEntity, doc);

                if (numeroChanged || fechaChanged) {
                    const updatePatch: Partial<MovimientoEntity> = {};
                    if (numeroChanged) updatePatch.documentoNumero = nextNumero;
                    if (fechaChanged) updatePatch.fecha = nextFecha;
                    await manager.update(
                        MovimientoEntity,
                        { documentoId: doc.id, tipo: TipoMovimiento.REMITO_ENTRADA },
                        updatePatch,
                    );
                }
            }

            // 2. Actualizar líneas existentes
            if (Array.isArray(dto.lines) && dto.lines.length > 0) {
                for (const lineDto of dto.lines) {
                    const mov = await manager.findOne(MovimientoEntity, {
                        where: {
                            id: lineDto.movementId,
                            documentoId: doc.id,
                            tipo: TipoMovimiento.REMITO_ENTRADA,
                            status: MovimientoStatus.ACTIVO,
                        },
                        lock: { mode: 'pessimistic_write' },
                    });
                    if (!mov) {
                        throw new NotFoundException(`Línea de remito ${lineDto.movementId} no encontrada o anulada.`);
                    }

                    // 2a. Renombrar / cambiar lote
                    if (lineDto.lotNumber !== undefined) {
                        const targetLotNumber = lineDto.lotNumber.trim();
                        if (!targetLotNumber) {
                            throw new BadRequestException('El número de lote/partida no puede quedar vacío.');
                        }
                        const currentBatch = mov.lotId
                            ? await manager.findOne(BatchEntity, { where: { id: mov.lotId } })
                            : null;

                        if (currentBatch && targetLotNumber !== currentBatch.lotNumber) {
                            const existingTarget = await manager.findOne(BatchEntity, {
                                where: { itemId: mov.itemId, lotNumber: targetLotNumber },
                            });

                            const otherRemitosWithBatch = await manager.count(MovimientoEntity, {
                                where: {
                                    lotId: currentBatch.id,
                                    tipo: TipoMovimiento.REMITO_ENTRADA,
                                    status: MovimientoStatus.ACTIVO,
                                    documentoId: Not(doc.id),
                                },
                            });

                            if (!existingTarget && otherRemitosWithBatch === 0) {
                                // Renombre directo en sitio: actualiza remito, stock, calidad, importaciones e historial sin movimientos extra
                                currentBatch.lotNumber = targetLotNumber;
                                await manager.save(BatchEntity, currentBatch);
                            } else {
                                // Merge con lote existente o lote compartido con otro remito: trasladar stock remanente
                                let targetBatch = existingTarget;
                                if (!targetBatch) {
                                    targetBatch = manager.create(BatchEntity, {
                                        itemId: mov.itemId,
                                        lotNumber: targetLotNumber,
                                        supplierId: currentBatch.supplierId ?? doc.partnerId,
                                        expirationDate: currentBatch.expirationDate,
                                        productionDate: currentBatch.productionDate,
                                        qualityStatus: currentBatch.qualityStatus,
                                        inspectionStatus: currentBatch.inspectionStatus,
                                        qualityChecks: currentBatch.qualityChecks,
                                        qualityTestedAt: currentBatch.qualityTestedAt,
                                        qualityTestedBy: currentBatch.qualityTestedBy,
                                        qualityNotes: currentBatch.qualityNotes,
                                        observaciones: currentBatch.observaciones,
                                    });
                                    targetBatch = await manager.save(BatchEntity, targetBatch);
                                }

                                const balances = await this.findOrderedBalances(manager, mov.itemId, currentBatch.id, mov.posicionId);
                                let toMovePrincipal = round3(Number(mov.qtyPrincipal));
                                let toMoveSecondary = mov.qtySecundaria != null ? round3(Number(mov.qtySecundaria)) : null;

                                for (const bal of balances) {
                                    if (toMovePrincipal <= EPS) break;
                                    const balP = round3(Number(bal.qtyPrincipal));
                                    const balS = bal.qtySecundaria != null ? round3(Number(bal.qtySecundaria)) : 0;
                                    const takeP = round3(Math.min(balP, toMovePrincipal));
                                    const takeS = toMoveSecondary !== null
                                        ? (takeP >= balP - EPS ? balS : round3(Math.min(balS, toMoveSecondary)))
                                        : (takeP >= balP - EPS && balS > 0 ? balS : null);

                                    if (takeP > EPS) {
                                        const obs = `Corrección de partida en Remito #${doc.numero}: ${currentBatch.lotNumber} → ${targetLotNumber}`;
                                        await this.movimientosService.registrar({
                                            tipo: TipoMovimiento.AJUSTE_RESTA,
                                            depositoId: bal.depositoId,
                                            posicionId: bal.posicionId,
                                            itemId: mov.itemId,
                                            lotId: currentBatch.id,
                                            qtyPrincipal: takeP,
                                            qtySecundaria: takeS,
                                            documentoNumero: doc.numero,
                                            fecha: today,
                                            userId: userId ?? null,
                                            observaciones: obs,
                                        }, manager);
                                        await this.movimientosService.registrar({
                                            tipo: TipoMovimiento.AJUSTE_SUMA,
                                            depositoId: bal.depositoId,
                                            posicionId: bal.posicionId,
                                            itemId: mov.itemId,
                                            lotId: targetBatch.id,
                                            qtyPrincipal: takeP,
                                            qtySecundaria: takeS,
                                            documentoNumero: doc.numero,
                                            fecha: today,
                                            userId: userId ?? null,
                                            observaciones: obs,
                                        }, manager);

                                        toMovePrincipal = round3(toMovePrincipal - takeP);
                                        if (toMoveSecondary !== null && takeS !== null) {
                                            toMoveSecondary = round3(Math.max(0, toMoveSecondary - takeS));
                                        }
                                    }
                                }

                                mov.lotId = targetBatch.id;
                            }
                        }
                    }

                    // 2b. Ajustar cantidades (principal y secundaria)
                    const oldQtyP = round3(Number(mov.qtyPrincipal));
                    const oldQtyS = mov.qtySecundaria != null ? round3(Number(mov.qtySecundaria)) : null;
                    const newQtyP = lineDto.qtyPrincipal !== undefined ? round3(Number(lineDto.qtyPrincipal)) : oldQtyP;
                    const newQtyS = lineDto.qtySecundaria !== undefined
                        ? (lineDto.qtySecundaria === null ? null : round3(Number(lineDto.qtySecundaria)))
                        : oldQtyS;

                    if (!Number.isFinite(newQtyP) || newQtyP <= 0) {
                        throw new BadRequestException('La cantidad principal debe ser mayor a cero.');
                    }
                    if (newQtyS !== null && (!Number.isFinite(newQtyS) || newQtyS < 0)) {
                        throw new BadRequestException('La cantidad secundaria no puede ser negativa.');
                    }

                    const deltaP = round3(newQtyP - oldQtyP);
                    const deltaS = newQtyS !== null || oldQtyS !== null
                        ? round3((newQtyS ?? 0) - (oldQtyS ?? 0))
                        : 0;

                    if (Math.abs(deltaP) > EPS || Math.abs(deltaS) > EPS) {
                        const balances = await this.findOrderedBalances(manager, mov.itemId, mov.lotId, mov.posicionId);

                        if (deltaP >= 0 && deltaS >= 0) {
                            // Suma: agregar en la primera posición donde esté el lote o en la posición original de ingreso
                            const targetPosId = balances[0]?.posicionId ?? mov.posicionId;
                            await this.movimientosService.registrar({
                                tipo: TipoMovimiento.AJUSTE_SUMA,
                                posicionId: targetPosId,
                                itemId: mov.itemId,
                                lotId: mov.lotId,
                                qtyPrincipal: Math.max(0, deltaP),
                                qtySecundaria: deltaS > EPS ? deltaS : null,
                                documentoNumero: doc.numero,
                                fecha: today,
                                userId: userId ?? null,
                                observaciones: `Corrección de cantidad (+) en Remito #${doc.numero}`,
                            }, manager);
                        } else if (deltaP <= 0 && deltaS <= 0) {
                            // Resta: descontar desde posiciones actuales verificando que no supere lo disponible
                            const needP = round3(Math.abs(deltaP));
                            const needS = round3(Math.abs(deltaS));
                            const availP = round3(balances.reduce((acc, b) => acc + Number(b.qtyPrincipal || 0), 0));
                            const availS = round3(balances.reduce((acc, b) => acc + Number(b.qtySecundaria || 0), 0));

                            if (needP > availP + EPS) {
                                const consumedApprox = round3(Math.max(0, oldQtyP - availP));
                                throw new BadRequestException(
                                    `No se puede reducir la cantidad a ${newQtyP} kg porque solo quedan ${availP} kg en stock (ya se consumieron aprox. ${consumedApprox} kg).`
                                );
                            }
                            if (needS > availS + EPS) {
                                throw new BadRequestException(
                                    `No se puede reducir los bultos a ${newQtyS ?? 0} porque solo quedan ${availS} en stock.`
                                );
                            }

                            await this.withdrawAcrossBalances(manager, balances, {
                                tipo: TipoMovimiento.AJUSTE_RESTA,
                                itemId: mov.itemId,
                                lotId: mov.lotId,
                                qtyPrincipal: needP,
                                qtySecundaria: needS > EPS ? needS : null,
                                documentoNumero: doc.numero,
                                fecha: today,
                                userId: userId ?? null,
                                observaciones: `Corrección de cantidad (-) en Remito #${doc.numero}`,
                            });
                        } else {
                            // Signos mixtos (ej: subió kg pero bajó bultos): aplicar en 2 pasos
                            const targetPosId = balances[0]?.posicionId ?? mov.posicionId;
                            if (deltaP > EPS) {
                                await this.movimientosService.registrar({
                                    tipo: TipoMovimiento.AJUSTE_SUMA,
                                    posicionId: targetPosId,
                                    itemId: mov.itemId,
                                    lotId: mov.lotId,
                                    qtyPrincipal: deltaP,
                                    qtySecundaria: null,
                                    documentoNumero: doc.numero,
                                    fecha: today,
                                    userId: userId ?? null,
                                    observaciones: `Corrección de cantidad (+) en Remito #${doc.numero}`,
                                }, manager);
                            } else if (deltaP < -EPS) {
                                await this.withdrawAcrossBalances(manager, balances, {
                                    tipo: TipoMovimiento.AJUSTE_RESTA,
                                    itemId: mov.itemId,
                                    lotId: mov.lotId,
                                    qtyPrincipal: Math.abs(deltaP),
                                    qtySecundaria: null,
                                    documentoNumero: doc.numero,
                                    fecha: today,
                                    userId: userId ?? null,
                                    observaciones: `Corrección de cantidad (-) en Remito #${doc.numero}`,
                                });
                            }
                            if (deltaS > EPS) {
                                await this.movimientosService.registrar({
                                    tipo: TipoMovimiento.AJUSTE_SUMA,
                                    posicionId: targetPosId,
                                    itemId: mov.itemId,
                                    lotId: mov.lotId,
                                    qtyPrincipal: 0,
                                    qtySecundaria: deltaS,
                                    documentoNumero: doc.numero,
                                    fecha: today,
                                    userId: userId ?? null,
                                    observaciones: `Corrección de bultos (+) en Remito #${doc.numero}`,
                                }, manager);
                            } else if (deltaS < -EPS) {
                                const freshBalances = await this.findOrderedBalances(manager, mov.itemId, mov.lotId, mov.posicionId);
                                await this.withdrawAcrossBalances(manager, freshBalances, {
                                    tipo: TipoMovimiento.AJUSTE_RESTA,
                                    itemId: mov.itemId,
                                    lotId: mov.lotId,
                                    qtyPrincipal: 0,
                                    qtySecundaria: Math.abs(deltaS),
                                    documentoNumero: doc.numero,
                                    fecha: today,
                                    userId: userId ?? null,
                                    observaciones: `Corrección de bultos (-) en Remito #${doc.numero}`,
                                });
                            }
                        }

                        mov.qtyPrincipal = newQtyP;
                        mov.qtySecundaria = newQtyS;
                    }

                    if (lineDto.observaciones !== undefined) {
                        mov.observaciones = lineDto.observaciones?.trim() || null;
                    }

                    await manager.save(MovimientoEntity, mov);
                }
            }

            // 3. Agregar líneas nuevas si se enviaron
            if (Array.isArray(dto.newLines) && dto.newLines.length > 0) {
                const isQuarantine = await this.systemConfigService.isQuarantineEnabled();
                for (const line of dto.newLines) {
                    if (!Number.isFinite(Number(line.qtyPrincipal)) || Number(line.qtyPrincipal) <= 0) {
                        throw new BadRequestException('Todas las cantidades principales deben ser mayores a cero.');
                    }
                    let itemId = line.itemId;
                    if (!itemId && line.codigoInterno) {
                        const item = await this.itemsService.upsertByCode({
                            codigoInterno: line.codigoInterno,
                            descripcion: line.descripcion ?? line.codigoInterno,
                            categoria: line.categoria ?? 'GENERAL',
                            unidadPrincipal: line.unidadPrincipal ?? 'KG',
                            trackLot: line.trackLot ?? false,
                        });
                        itemId = item.id;
                    }
                    if (!itemId) throw new BadRequestException('Cada nueva línea debe tener un material seleccionado.');

                    const lotNumber = line.lotNumber?.trim() || `AUTO-${doc.numero}-${itemId.slice(0, 8)}`;
                    let batch = await manager.findOneBy(BatchEntity, { itemId, lotNumber });
                    if (!batch) {
                        batch = manager.create(BatchEntity, {
                            itemId,
                            lotNumber,
                            supplierId: doc.partnerId,
                            expirationDate: line.expirationDate ? (new Date(line.expirationDate) as any) : null,
                            productionDate: line.productionDate ? (new Date(line.productionDate) as any) : null,
                            qualityStatus: isQuarantine ? BatchQualityStatus.QUARANTINE : BatchQualityStatus.RELEASED,
                            inspectionStatus: BatchInspectionStatus.SIN_TESTEAR,
                            qualityTestedAt: null,
                            qualityTestedBy: null,
                        });
                        batch = await manager.save(BatchEntity, batch);
                    }

                    let effectivePosicionId = line.posicionId;
                    if (effectivePosicionId && effectivePosicionId.toUpperCase() === 'ENTRADA') {
                        effectivePosicionId = undefined;
                    }
                    if (!effectivePosicionId && doc.depositoId) {
                        const allPos = await manager.find(PositionEntity, { where: { depositoId: doc.depositoId } });
                        const pos = allPos.find((p) => p.codigo.toUpperCase() === 'ENTRADA');
                        if (pos) effectivePosicionId = pos.id;
                    }
                    if (!effectivePosicionId) {
                        throw new BadRequestException('No se pudo determinar la posición de destino para la nueva línea.');
                    }
                    const pos = await manager.findOneBy(PositionEntity, { id: effectivePosicionId });
                    if (!pos) throw new BadRequestException(`Posición ${effectivePosicionId} no encontrada.`);

                    await this.movimientosService.registrar({
                        tipo: TipoMovimiento.REMITO_ENTRADA,
                        depositoId: pos.depositoId,
                        posicionId: effectivePosicionId,
                        itemId,
                        lotId: batch.id,
                        supplierId: doc.partnerId,
                        qtyPrincipal: Number(line.qtyPrincipal),
                        qtySecundaria: line.qtySecundaria != null ? Number(line.qtySecundaria) : null,
                        documentoId: doc.id,
                        documentoNumero: doc.numero,
                        fecha: doc.fecha,
                        userId: userId ?? null,
                    }, manager);
                }
            }
        });

        return this.findOne(id);
    }

    /**
     * Subdivide una partida/lote de una línea del remito de entrada en múltiples partidas normales (BatchEntity),
     * trasladando el stock remanente en sus posiciones actuales, reasignando opcionalmente consumos previos,
     * y desdoblando la línea del remito de entrada sin duplicar stock ni ensuciar consumos.
     */
    async splitLineLot(
        remitoId: string,
        movementId: string,
        dto: SplitRemitoLineLotDto,
        userId?: string | null,
    ): Promise<any> {
        if (!Array.isArray(dto.allocations) || dto.allocations.length === 0) {
            if (!Array.isArray(dto.reassignConsumptions) || dto.reassignConsumptions.length === 0) {
                throw new BadRequestException('Debés especificar al menos una partida destino para subdividir.');
            }
        }

        const today = new Date().toISOString().split('T')[0];

        await this.dataSource.transaction(async (manager: EntityManager) => {
            const doc = await manager.findOne(DocumentoEntity, {
                where: { id: remitoId, tipo: TipoDocumento.REMITO_ENTRADA },
                lock: { mode: 'pessimistic_write' },
            });
            if (!doc) throw new NotFoundException(`Remito de entrada ${remitoId} no encontrado`);
            if (doc.status === DocumentoStatus.ANULADO) {
                throw new BadRequestException('No se puede subdividir una partida de un remito anulado.');
            }

            const originalMov = await manager.findOne(MovimientoEntity, {
                where: {
                    id: movementId,
                    documentoId: remitoId,
                    tipo: TipoMovimiento.REMITO_ENTRADA,
                    status: MovimientoStatus.ACTIVO,
                },
                lock: { mode: 'pessimistic_write' },
            });
            if (!originalMov) {
                throw new NotFoundException(`Línea ${movementId} no encontrada o anulada en este remito.`);
            }
            if (!originalMov.lotId) {
                throw new BadRequestException('Esta línea no tiene una partida asociada para subdividir.');
            }

            const originalBatch = await manager.findOne(BatchEntity, { where: { id: originalMov.lotId } });
            if (!originalBatch) throw new NotFoundException('Partida original no encontrada.');

            const balances = await this.findOrderedBalances(manager, originalMov.itemId, originalMov.lotId, originalMov.posicionId);
            const totalAvailablePrincipal = round3(balances.reduce((acc, b) => acc + Number(b.qtyPrincipal || 0), 0));
            const totalAvailableSecondary = round3(balances.reduce((acc, b) => acc + Number(b.qtySecundaria || 0), 0));

            const allocations = (dto.allocations || []).map((a) => ({
                lotNumber: (a.lotNumber || '').trim(),
                qtyPrincipal: round3(Number(a.qtyPrincipal || 0)),
                qtySecundaria: a.qtySecundaria != null && a.qtySecundaria !== ('' as any) ? round3(Number(a.qtySecundaria)) : null,
                posicionId: a.posicionId || undefined,
                expirationDate: a.expirationDate || null,
                productionDate: a.productionDate || null,
            }));

            for (const a of allocations) {
                if (!a.lotNumber) throw new BadRequestException('Todas las partidas destino deben tener un número de lote.');
                if (!Number.isFinite(a.qtyPrincipal) || a.qtyPrincipal <= 0) {
                    throw new BadRequestException(`La cantidad para el lote "${a.lotNumber}" debe ser mayor a cero.`);
                }
                if (a.qtySecundaria !== null && (!Number.isFinite(a.qtySecundaria) || a.qtySecundaria < 0)) {
                    throw new BadRequestException(`La cantidad de bultos para el lote "${a.lotNumber}" no puede ser negativa.`);
                }
            }

            const totalAllocatedPrincipal = round3(allocations.reduce((acc, a) => acc + a.qtyPrincipal, 0));
            if (totalAvailablePrincipal > EPS && Math.abs(totalAllocatedPrincipal - totalAvailablePrincipal) > 0.02) {
                throw new BadRequestException(
                    `La suma de las partidas (${totalAllocatedPrincipal} kg) debe coincidir exactamente con el stock disponible actual (${totalAvailablePrincipal} kg).`
                );
            }
            if (totalAvailablePrincipal <= EPS && totalAllocatedPrincipal > EPS) {
                throw new BadRequestException('No queda stock disponible en depósito para distribuir.');
            }

            // Resolver / crear todas las partidas destino (como BatchEntity normales)
            const batchByLotNumber = new Map<string, BatchEntity>();
            batchByLotNumber.set(originalBatch.lotNumber, originalBatch);

            const ensureBatch = async (
                lotNumber: string,
                expDate?: string | null,
                prodDate?: string | null,
            ): Promise<BatchEntity> => {
                const clean = lotNumber.trim();
                const cached = batchByLotNumber.get(clean);
                if (cached) return cached;

                let existing = await manager.findOne(BatchEntity, {
                    where: { itemId: originalMov.itemId, lotNumber: clean },
                });
                if (!existing) {
                    existing = manager.create(BatchEntity, {
                        itemId: originalMov.itemId,
                        lotNumber: clean,
                        supplierId: originalBatch.supplierId ?? doc.partnerId,
                        expirationDate: expDate ? (new Date(expDate) as any) : originalBatch.expirationDate,
                        productionDate: prodDate ? (new Date(prodDate) as any) : originalBatch.productionDate,
                        qualityStatus: originalBatch.qualityStatus,
                        inspectionStatus: originalBatch.inspectionStatus,
                        qualityChecks: originalBatch.qualityChecks,
                        qualityTestedAt: originalBatch.qualityTestedAt,
                        qualityTestedBy: originalBatch.qualityTestedBy,
                        qualityNotes: originalBatch.qualityNotes,
                        observaciones: originalBatch.observaciones,
                    });
                    existing = await manager.save(BatchEntity, existing);
                }
                batchByLotNumber.set(clean, existing);
                return existing;
            };

            // Acumuladores por batchId para reconstruir las líneas del Remito de Entrada
            const enteredByBatch = new Map<string, { batch: BatchEntity; qtyPrincipal: number; qtySecundaria: number }>();
            const addEntered = (batch: BatchEntity, p: number, s: number) => {
                const curr = enteredByBatch.get(batch.id) || { batch, qtyPrincipal: 0, qtySecundaria: 0 };
                curr.qtyPrincipal = round3(curr.qtyPrincipal + p);
                curr.qtySecundaria = round3(curr.qtySecundaria + s);
                enteredByBatch.set(batch.id, curr);
            };

            // 1. Trasladar stock remanente en sus posiciones actuales
            if (allocations.length > 0 && totalAvailablePrincipal > EPS) {
                const hasExplicitPositions = allocations.every((a) => Boolean(a.posicionId));

                if (hasExplicitPositions) {
                    // Agrupar asignaciones por posición y validar que cada posición cuadre
                    const byPos = new Map<string, typeof allocations>();
                    for (const a of allocations) {
                        const list = byPos.get(a.posicionId!) || [];
                        list.push(a);
                        byPos.set(a.posicionId!, list);
                    }

                    for (const bal of balances) {
                        const posAllocs = byPos.get(bal.posicionId) || [];
                        const balP = round3(Number(bal.qtyPrincipal));
                        const balS = bal.qtySecundaria != null ? round3(Number(bal.qtySecundaria)) : 0;
                        const sumPosP = round3(posAllocs.reduce((acc, a) => acc + a.qtyPrincipal, 0));

                        if (Math.abs(sumPosP - balP) > 0.02) {
                            throw new BadRequestException(
                                `En la posición ${bal.posicion?.codigo || bal.posicionId}, la suma asignada (${sumPosP} kg) debe coincidir con el stock disponible (${balP} kg).`
                            );
                        }

                        // Calcular qtySecundaria exacta por asignación para drenar balS sin dejar residuo
                        const computedSec = this.distributeSecondary(posAllocs, balP, balS);

                        for (let i = 0; i < posAllocs.length; i++) {
                            const alloc = posAllocs[i];
                            const targetBatch = await ensureBatch(alloc.lotNumber, alloc.expirationDate, alloc.productionDate);
                            const secVal = computedSec[i];

                            if (targetBatch.id !== originalBatch.id) {
                                const obs = `División de partida (Remito #${doc.numero}): ${originalBatch.lotNumber} → ${targetBatch.lotNumber}${dto.observaciones ? ` | ${dto.observaciones}` : ''}`;
                                await this.movimientosService.registrar({
                                    tipo: TipoMovimiento.AJUSTE_RESTA,
                                    depositoId: bal.depositoId,
                                    posicionId: bal.posicionId,
                                    itemId: originalMov.itemId,
                                    lotId: originalBatch.id,
                                    qtyPrincipal: alloc.qtyPrincipal,
                                    qtySecundaria: balS > EPS || secVal > EPS ? secVal : null,
                                    documentoNumero: doc.numero,
                                    fecha: today,
                                    userId: userId ?? null,
                                    observaciones: obs,
                                }, manager);
                                await this.movimientosService.registrar({
                                    tipo: TipoMovimiento.AJUSTE_SUMA,
                                    depositoId: bal.depositoId,
                                    posicionId: bal.posicionId,
                                    itemId: originalMov.itemId,
                                    lotId: targetBatch.id,
                                    qtyPrincipal: alloc.qtyPrincipal,
                                    qtySecundaria: balS > EPS || secVal > EPS ? secVal : null,
                                    documentoNumero: doc.numero,
                                    fecha: today,
                                    userId: userId ?? null,
                                    observaciones: obs,
                                }, manager);
                            }

                            addEntered(targetBatch, alloc.qtyPrincipal, secVal);
                        }
                    }
                } else {
                    // Distribución global automática sobre las posiciones actuales
                    const computedGlobalSec = this.distributeSecondary(allocations, totalAvailablePrincipal, totalAvailableSecondary);
                    const remainingByBal = balances.map((b) => ({
                        bal: b,
                        remP: round3(Number(b.qtyPrincipal)),
                        remS: b.qtySecundaria != null ? round3(Number(b.qtySecundaria)) : 0,
                    }));

                    for (let i = 0; i < allocations.length; i++) {
                        const alloc = allocations[i];
                        const targetBatch = await ensureBatch(alloc.lotNumber, alloc.expirationDate, alloc.productionDate);
                        let needP = alloc.qtyPrincipal;
                        let needS = computedGlobalSec[i];
                        let movedS = 0;

                        for (const slot of remainingByBal) {
                            if (needP <= EPS) break;
                            if (slot.remP <= EPS) continue;

                            const takeP = round3(Math.min(slot.remP, needP));
                            const drainingSlot = takeP >= slot.remP - EPS;
                            const takeS = drainingSlot
                                ? slot.remS
                                : round3(Math.min(slot.remS, needS));

                            if (targetBatch.id !== originalBatch.id) {
                                const obs = `División de partida (Remito #${doc.numero}): ${originalBatch.lotNumber} → ${targetBatch.lotNumber}${dto.observaciones ? ` | ${dto.observaciones}` : ''}`;
                                await this.movimientosService.registrar({
                                    tipo: TipoMovimiento.AJUSTE_RESTA,
                                    depositoId: slot.bal.depositoId,
                                    posicionId: slot.bal.posicionId,
                                    itemId: originalMov.itemId,
                                    lotId: originalBatch.id,
                                    qtyPrincipal: takeP,
                                    qtySecundaria: slot.remS > EPS || takeS > EPS ? takeS : null,
                                    documentoNumero: doc.numero,
                                    fecha: today,
                                    userId: userId ?? null,
                                    observaciones: obs,
                                }, manager);
                                await this.movimientosService.registrar({
                                    tipo: TipoMovimiento.AJUSTE_SUMA,
                                    depositoId: slot.bal.depositoId,
                                    posicionId: slot.bal.posicionId,
                                    itemId: originalMov.itemId,
                                    lotId: targetBatch.id,
                                    qtyPrincipal: takeP,
                                    qtySecundaria: slot.remS > EPS || takeS > EPS ? takeS : null,
                                    documentoNumero: doc.numero,
                                    fecha: today,
                                    userId: userId ?? null,
                                    observaciones: obs,
                                }, manager);
                            }

                            slot.remP = round3(slot.remP - takeP);
                            slot.remS = round3(Math.max(0, slot.remS - takeS));
                            needP = round3(needP - takeP);
                            needS = round3(Math.max(0, needS - takeS));
                            movedS = round3(movedS + takeS);
                        }

                        addEntered(targetBatch, alloc.qtyPrincipal, movedS || computedGlobalSec[i]);
                    }
                }
            }

            // 2. Reasignar consumos previos (opcional, sin alterar kilos, fechas ni balances)
            if (Array.isArray(dto.reassignConsumptions) && dto.reassignConsumptions.length > 0) {
                for (const rc of dto.reassignConsumptions) {
                    const targetLotNumber = (rc.lotNumber || '').trim();
                    if (!targetLotNumber) continue;

                    const consMov = await manager.findOne(MovimientoEntity, {
                        where: {
                            id: rc.movementId,
                            itemId: originalMov.itemId,
                            lotId: originalBatch.id,
                            status: MovimientoStatus.ACTIVO,
                            tipo: In([TipoMovimiento.REMITO_SALIDA, TipoMovimiento.ENTREGA_PRODUCCION]),
                        },
                        lock: { mode: 'pessimistic_write' },
                    });
                    if (!consMov) continue;

                    const targetBatch = await ensureBatch(targetLotNumber);

                    if (targetBatch.id !== originalBatch.id) {
                        const tag = `[Partida corregida: ${originalBatch.lotNumber} → ${targetBatch.lotNumber}]`;
                        consMov.lotId = targetBatch.id;
                        consMov.observaciones = consMov.observaciones
                            ? `${consMov.observaciones} ${tag}`
                            : tag;
                        await manager.save(MovimientoEntity, consMov);
                    }

                    addEntered(
                        targetBatch,
                        round3(Number(consMov.qtyPrincipal || 0)),
                        consMov.qtySecundaria != null ? round3(Number(consMov.qtySecundaria)) : 0,
                    );
                }
            }

            // 3. Reconstruir líneas del Remito de Entrada para reflejar las partidas reales
            // Si quedaron consumos previos NO reasignados (o diferencia contra el total original del remito), se mantienen en la partida original
            const sumEnteredP = round3(
                Array.from(enteredByBatch.values()).reduce((acc, e) => acc + e.qtyPrincipal, 0),
            );
            const sumEnteredS = round3(
                Array.from(enteredByBatch.values()).reduce((acc, e) => acc + e.qtySecundaria, 0),
            );
            const originalP = round3(Number(originalMov.qtyPrincipal || 0));
            const originalS = originalMov.qtySecundaria != null ? round3(Number(originalMov.qtySecundaria)) : 0;

            const leftoverP = round3(originalP - sumEnteredP);
            const leftoverS = round3(Math.max(0, originalS - sumEnteredS));
            if (leftoverP > EPS) {
                addEntered(originalBatch, leftoverP, leftoverS);
            }

            const entries = Array.from(enteredByBatch.values()).filter((e) => e.qtyPrincipal > EPS);
            if (entries.length > 0) {
                // Actualizar la línea original en sitio (UPDATE no dispara MovimientoSubscriber.afterInsert)
                const first = entries[0];
                await manager.update(MovimientoEntity, originalMov.id, {
                    lotId: first.batch.id,
                    qtyPrincipal: first.qtyPrincipal,
                    qtySecundaria: originalMov.qtySecundaria != null || first.qtySecundaria > EPS ? first.qtySecundaria : null,
                    observaciones: originalMov.observaciones
                        ? `${originalMov.observaciones} [Dividido desde ${originalBatch.lotNumber}]`
                        : `Dividido desde partida ${originalBatch.lotNumber}`,
                });

                // Insertar las líneas adicionales con QueryBuilder.insert() para NO disparar MovimientoSubscriber.afterInsert
                // (porque stock_balance ya fue actualizado exactamente en el paso 1)
                if (entries.length > 1) {
                    const extraRows = entries.slice(1).map((entry) => ({
                        tipo: TipoMovimiento.REMITO_ENTRADA,
                        posicionId: originalMov.posicionId,
                        itemId: originalMov.itemId,
                        lotId: entry.batch.id,
                        qtyPrincipal: entry.qtyPrincipal,
                        qtySecundaria: originalMov.qtySecundaria != null || entry.qtySecundaria > EPS ? entry.qtySecundaria : null,
                        documentoId: doc.id,
                        documentoNumero: doc.numero,
                        status: MovimientoStatus.ACTIVO,
                        fecha: originalMov.fecha,
                        userId: userId ?? originalMov.userId ?? null,
                        observaciones: `División de partida desde ${originalBatch.lotNumber}`,
                    }));

                    await manager
                        .createQueryBuilder()
                        .insert()
                        .into(MovimientoEntity)
                        .values(extraRows)
                        .execute();
                }
            }
        });

        return this.findOne(remitoId);
    }

    async removeLine(movementId: string): Promise<void> {
        await this.movimientosService.cancelar(movementId);
    }

    async remove(id: string, options?: CancelRemitoEntradaOptions): Promise<void> {
        const useSmartMode = Boolean(options?.fromCurrentPositions || options?.keepConsumptions);
        const today = new Date().toISOString().split('T')[0];

        await this.dataSource.transaction(async (manager: EntityManager) => {
            // Bloquear cabecera para evitar doble anulación concurrente
            const doc = await manager.findOne(DocumentoEntity, {
                where: { id },
                lock: { mode: 'pessimistic_write' },
            });
            if (!doc || doc.status === DocumentoStatus.ANULADO) return;

            // 1. Anular la cabecera del documento
            doc.status = DocumentoStatus.ANULADO;
            await manager.save(DocumentoEntity, doc);

            // 2. Anular todos sus movimientos activos de entrada (bloqueados)
            const movements = await manager.find(MovimientoEntity, {
                where: {
                    documentoId: id,
                    tipo: TipoMovimiento.REMITO_ENTRADA,
                    status: MovimientoStatus.ACTIVO,
                },
                lock: { mode: 'pessimistic_write' },
            });

            // Cancelar tareas PUTAWAY pendientes asociadas a estos ingresos para no dejar tareas huérfanas
            for (const mov of movements) {
                if (mov.lotId) {
                    await manager.update(
                        TaskPersistenceEntity,
                        {
                            type: TaskType.PUTAWAY,
                            itemId: mov.itemId,
                            batchId: mov.lotId,
                            sourcePositionId: mov.posicionId,
                            status: TaskStatus.PENDING,
                        },
                        {
                            status: TaskStatus.CANCELLED,
                            completedAt: new Date(),
                            resultNotes: `Cancelada automáticamente por anulación de Remito #${doc.numero}`,
                        },
                    );
                }
            }

            if (!useSmartMode) {
                for (const mov of movements) {
                    await this.movimientosService.cancelar(mov.id, manager);
                }
                return;
            }

            for (const mov of movements) {
                mov.status = MovimientoStatus.ANULADO;
                await manager.save(MovimientoEntity, mov);

                const balances = await this.findOrderedBalances(manager, mov.itemId, mov.lotId, mov.posicionId);
                const availP = round3(balances.reduce((acc, b) => acc + Number(b.qtyPrincipal || 0), 0));
                const availS = round3(balances.reduce((acc, b) => acc + Number(b.qtySecundaria || 0), 0));

                const targetP = round3(Number(mov.qtyPrincipal || 0));
                const targetS = mov.qtySecundaria != null ? round3(Number(mov.qtySecundaria)) : null;

                if (availP + EPS < targetP && !options?.keepConsumptions) {
                    const faltante = round3(targetP - availP);
                    throw new BadRequestException(
                        `No se puede anular el remito completo porque ya se consumieron ${faltante} kg (solo quedan ${availP} kg en stock). Confirmá la opción de mantener consumos o editá el remito.`
                    );
                }

                const withdrawP = round3(Math.min(targetP, availP));
                const withdrawS = targetS !== null ? round3(Math.min(targetS, availS)) : (availS > EPS && withdrawP >= availP - EPS ? availS : null);

                if (withdrawP > EPS || (withdrawS !== null && withdrawS > EPS)) {
                    const obs = options?.keepConsumptions && availP + EPS < targetP
                        ? `Anulación de Remito #${doc.numero} (se retira remanente y se mantienen consumos previos)`
                        : `Anulación de Remito #${doc.numero} desde posiciones actuales`;

                    await this.withdrawAcrossBalances(manager, balances, {
                        tipo: TipoMovimiento.ANULACION_ENTRADA,
                        itemId: mov.itemId,
                        lotId: mov.lotId,
                        qtyPrincipal: withdrawP,
                        qtySecundaria: withdrawS,
                        documentoId: doc.id,
                        documentoNumero: doc.numero,
                        fecha: today,
                        userId: options?.userId ?? mov.userId ?? null,
                        observaciones: obs,
                    });
                }
            }
        });
    }

    // ─── Helpers privados ─────────────────────────────────────────────────────────

    private async findOrderedBalances(
        manager: EntityManager,
        itemId: string,
        lotId: string | null,
        preferredPosicionId?: string | null,
    ): Promise<StockBalanceEntity[]> {
        const balances = await manager.find(StockBalanceEntity, {
            where: {
                itemId,
                lotId: lotId ?? IsNull(),
            },
            relations: ['posicion'],
        });

        return balances
            .filter((b) => Number(b.qtyPrincipal || 0) > EPS || Number(b.qtySecundaria || 0) > EPS)
            .sort((a, b) => {
                if (preferredPosicionId) {
                    if (a.posicionId === preferredPosicionId && b.posicionId !== preferredPosicionId) return -1;
                    if (b.posicionId === preferredPosicionId && a.posicionId !== preferredPosicionId) return 1;
                }
                return Number(b.qtyPrincipal) - Number(a.qtyPrincipal);
            });
    }

    private distributeSecondary(
        allocations: { qtyPrincipal: number; qtySecundaria: number | null }[],
        totalP: number,
        totalS: number,
    ): number[] {
        if (allocations.length === 0) return [];
        if (totalS <= EPS) {
            return allocations.map((a) => (a.qtySecundaria != null ? round3(a.qtySecundaria) : 0));
        }

        const allProvided = allocations.every((a) => a.qtySecundaria !== null);
        if (allProvided) {
            const sumS = round3(allocations.reduce((acc, a) => acc + Number(a.qtySecundaria || 0), 0));
            if (Math.abs(sumS - totalS) <= 0.05) {
                // Ajustar último elemento si hay diferencia mínima de redondeo para no dejar residuo
                const res = allocations.map((a) => round3(Number(a.qtySecundaria || 0)));
                const diff = round3(totalS - sumS);
                if (Math.abs(diff) > 0 && res.length > 0) {
                    res[res.length - 1] = round3(Math.max(0, res[res.length - 1] + diff));
                }
                return res;
            }
        }

        // Distribuir proporcionalmente según qtyPrincipal, dando el resto exacto al último
        const res: number[] = [];
        let assigned = 0;
        const isIntegerTotal = Math.abs(totalS - Math.round(totalS)) < 0.001;

        for (let i = 0; i < allocations.length; i++) {
            if (i === allocations.length - 1) {
                res.push(round3(Math.max(0, totalS - assigned)));
            } else {
                const raw = totalP > EPS ? (allocations[i].qtyPrincipal / totalP) * totalS : 0;
                const val = isIntegerTotal ? Math.round(raw) : round3(raw);
                const clamped = Math.min(val, round3(Math.max(0, totalS - assigned)));
                res.push(clamped);
                assigned = round3(assigned + clamped);
            }
        }
        return res;
    }

    private async withdrawAcrossBalances(
        manager: EntityManager,
        balances: StockBalanceEntity[],
        params: {
            tipo: TipoMovimiento;
            itemId: string;
            lotId: string | null;
            qtyPrincipal: number;
            qtySecundaria: number | null;
            documentoId?: string | null;
            documentoNumero?: string | null;
            fecha: string;
            userId?: string | null;
            observaciones: string;
        },
    ): Promise<void> {
        let remP = round3(params.qtyPrincipal);
        let remS = params.qtySecundaria !== null ? round3(params.qtySecundaria) : null;

        for (const bal of balances) {
            if (remP <= EPS && (remS === null || remS <= EPS)) break;

            const balP = round3(Number(bal.qtyPrincipal || 0));
            const balS = bal.qtySecundaria != null ? round3(Number(bal.qtySecundaria)) : 0;

            const takeP = round3(Math.min(balP, remP));
            let takeS: number | null = null;
            if (remS !== null) {
                takeS = takeP >= balP - EPS && remS >= balS - EPS
                    ? balS
                    : round3(Math.min(balS, remS));
            } else if (takeP >= balP - EPS && balS > EPS) {
                takeS = balS;
            }

            if (takeP <= EPS && (takeS === null || takeS <= EPS)) continue;

            await this.movimientosService.registrar({
                tipo: params.tipo,
                depositoId: bal.depositoId,
                posicionId: bal.posicionId,
                itemId: params.itemId,
                lotId: params.lotId,
                qtyPrincipal: takeP,
                qtySecundaria: takeS,
                documentoId: params.documentoId ?? null,
                documentoNumero: params.documentoNumero ?? null,
                fecha: params.fecha,
                userId: params.userId ?? null,
                observaciones: params.observaciones,
            }, manager);

            remP = round3(Math.max(0, remP - takeP));
            if (remS !== null && takeS !== null) {
                remS = round3(Math.max(0, remS - takeS));
            }
        }
    }
}
