import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, EntityManager, In } from 'typeorm';
import * as XLSX from 'xlsx';
import { StockBalanceEntity } from '../../infrastructure/persistence/entities/stock-balance.entity';
import { ItemEntity, RotacionType } from 'src/modules/config/infrastructure/persistence/entities/item.entity';
import { PositionEntity } from '../../infrastructure/persistence/entities/depot.entity';
import { BatchEntity, BatchInspectionStatus, BatchQualityStatus } from '../../infrastructure/persistence/entities/batch.entity';
import { MovimientosService } from './movimientos.service';
import { MovimientoEntity, MovimientoStatus, TipoMovimiento } from '../../infrastructure/persistence/entities/movimiento.entity';
import { DocumentoEntity, TipoDocumento, DocumentoStatus } from '../../infrastructure/persistence/entities/documento.entity';
import { PartnerOrigen } from '../../../config/infrastructure/persistence/entities/partner.entity';
import { ImportacionPosicionExcluidaEntity } from '../../../importaciones/infrastructure/persistence/entities/importacion-posicion-excluida.entity';
import { SystemConfigService } from '../../../config/application/services/system-config.service';

@Injectable()
export class StockService {
    constructor(
        @InjectRepository(StockBalanceEntity)
        private readonly stockRepo: Repository<StockBalanceEntity>,
        @InjectRepository(ItemEntity)
        private readonly itemRepo: Repository<ItemEntity>,
        @InjectRepository(PositionEntity)
        private readonly positionRepo: Repository<PositionEntity>,
        @InjectRepository(BatchEntity)
        private readonly batchRepo: Repository<BatchEntity>,
        @InjectRepository(DocumentoEntity)
        private readonly docRepo: Repository<DocumentoEntity>,
        @InjectRepository(MovimientoEntity)
        private readonly movRepo: Repository<MovimientoEntity>,
        @InjectRepository(ImportacionPosicionExcluidaEntity)
        private readonly excluidaRepo: Repository<ImportacionPosicionExcluidaEntity>,
        private readonly movimientosService: MovimientosService,
        private readonly systemConfigService: SystemConfigService,
        private readonly dataSource: DataSource,
    ) { }

    private isAllowed(user: any, depotId: string): boolean {
        if (!user || !user.role) return false;
        if (user.role.toUpperCase() === 'ADMIN') return true;
        const allowed = user.allowedDepotIds || [];
        return allowed.includes(depotId);
    }

    async findAll(filters: {
        depotId?: string;
        positionId?: string;
        supplierId?: string;
        itemId?: string;
        lotNumber?: string;
        categoria?: string;
        categoryId?: string;
        q?: string;
        limit?: number;
        includeRemitoInfo?: boolean;
    }, user?: any): Promise<any[]> {
        const isAdmin = user?.role?.toUpperCase() === 'ADMIN';
        const allowed = user?.allowedDepotIds || [];

        let qb = this.stockRepo
            .createQueryBuilder('sb')
            .leftJoinAndSelect('sb.batch', 'batch')
            .leftJoinAndSelect('sb.posicion', 'pos')
            .leftJoinAndSelect('pos.depot', 'depot')
            .leftJoinAndSelect('batch.item', 'item')
            .leftJoinAndSelect('item.category', 'category')
            .leftJoinAndSelect('batch.supplier', 'supplier')
            .leftJoinAndSelect('item.supplier', 'itemSupplier')
            .where('sb.qtyPrincipal > 0');

        if (filters.depotId) qb = qb.andWhere('sb.depositoId = :depotId', { depotId: filters.depotId });
        if (filters.positionId) qb = qb.andWhere('sb.posicionId = :positionId', { positionId: filters.positionId });
        if (filters.supplierId) qb = qb.andWhere('sb.supplierId = :supplierId', { supplierId: filters.supplierId });
        if (filters.itemId) qb = qb.andWhere('sb.itemId = :itemId', { itemId: filters.itemId });
        if (filters.categoria) qb = qb.andWhere('UPPER(pos.categoria) = UPPER(:categoria)', { categoria: filters.categoria });
        if (filters.categoryId) qb = qb.andWhere('item.categoryId = :categoryId', { categoryId: filters.categoryId });
        if (filters.lotNumber) qb = qb.andWhere('batch.lotNumber ILIKE :lot', { lot: `%${filters.lotNumber}%` });
        if (filters.q) {
            const normCol = (col: string) =>
                `translate(COALESCE(${col}, ''), 'áéíóúÁÉÍÓÚüÜñÑ', 'aeiouAEIOUuUnN')`;
            const tokens = filters.q
                .normalize('NFD')
                .replace(/[\u0300-\u036f]/g, '')
                .trim()
                .split(/\s+/)
                .filter(Boolean);
            tokens.forEach((token, index) => {
                qb = qb.andWhere(
                    `(${normCol('item.descripcion')} ILIKE :q${index} OR ${normCol('item.codigoInterno')} ILIKE :q${index} OR ${normCol('category.nombre')} ILIKE :q${index} OR ${normCol('supplier.name')} ILIKE :q${index} OR ${normCol('itemSupplier.name')} ILIKE :q${index} OR ${normCol('pos.codigo')} ILIKE :q${index} OR ${normCol('batch.lotNumber')} ILIKE :q${index} OR EXISTS (SELECT 1 FROM movimientos m_cont INNER JOIN documentos d_cont ON d_cont.id = m_cont."documentoId" INNER JOIN partners p_cont ON p_cont.id = d_cont."partnerId" WHERE m_cont."lotId" = sb."lotId" AND m_cont."itemId" = sb."itemId" AND m_cont.tipo = 'REMITO_ENTRADA' AND m_cont.status = 'ACTIVO' AND d_cont.tipo = 'REMITO_ENTRADA' AND d_cont.status = 'ACTIVO' AND p_cont.origen = 'TEMPORAL' AND RIGHT(TRIM(d_cont.numero), 5) ILIKE :q${index}))`,
                    { [`q${index}`]: `%${token}%` }
                );
            });
        }

        if (!isAdmin && allowed.length > 0) {
            if (filters.depotId && !allowed.includes(filters.depotId)) {
                return [];
            }
            if (!filters.depotId) {
                qb = qb.andWhere('sb.depositoId IN (:...allowed)', { allowed });
            }
        } else if (user && !isAdmin && allowed.length === 0) {
            return [];
        }

        qb = qb.orderBy('pos.codigo', 'ASC').addOrderBy('item.descripcion', 'ASC');

        if (filters.limit) qb = qb.limit(filters.limit);

        const rows = await qb.getMany();
        if (filters.includeRemitoInfo) {
            return this.enrichWithRemitoAndImportaciones(rows);
        }
        return this.enrichWithContainerInfo(rows);
    }

    private extractContainerNumber(numero?: string | null): string | null {
        const cleaned = (numero || '').trim();
        const match = cleaned.match(/(\d{4}[A-Za-z])$/);
        return match ? match[1].toUpperCase() : null;
    }

    private formatDateOnly(val?: Date | string | null): string | null {
        if (!val) return null;
        if (typeof val === 'string') return val.slice(0, 10);
        return val.toISOString().slice(0, 10);
    }

    private async enrichWithContainerInfo(rows: StockBalanceEntity[]): Promise<any[]> {
        if (rows.length === 0) return [];

        const temporalLotIds = Array.from(
            new Set(
                rows
                    .filter((r) => r.lotId && r.batch?.supplier?.origen === PartnerOrigen.TEMPORAL)
                    .map((r) => r.lotId as string),
            ),
        );

        if (temporalLotIds.length === 0) {
            return rows.map((row) => ({
                ...row,
                containerNumber: null,
                remitoFecha: null,
            }));
        }

        const movs = await this.movRepo
            .createQueryBuilder('mov')
            .innerJoinAndSelect('mov.documento', 'doc')
            .leftJoinAndSelect('doc.partner', 'partner')
            .where('mov.tipo = :tipo', { tipo: TipoMovimiento.REMITO_ENTRADA })
            .andWhere('mov.status = :movStatus', { movStatus: MovimientoStatus.ACTIVO })
            .andWhere('doc.tipo = :docTipo', { docTipo: TipoDocumento.REMITO_ENTRADA })
            .andWhere('doc.status = :docStatus', { docStatus: DocumentoStatus.ACTIVO })
            .andWhere('partner.origen = :origen', { origen: PartnerOrigen.TEMPORAL })
            .andWhere('mov.lotId IN (:...lotIds)', { lotIds: temporalLotIds })
            .orderBy('doc.fecha', 'ASC')
            .addOrderBy('doc.createdAt', 'ASC')
            .getMany();

        const docsByKey = new Map<string, DocumentoEntity[]>();
        for (const mov of movs) {
            if (!mov.documento) continue;
            const key = `${mov.itemId}::${mov.lotId}`;
            const list = docsByKey.get(key) || [];
            if (!list.some((d) => d.id === mov.documento!.id)) {
                list.push(mov.documento);
            }
            docsByKey.set(key, list);
        }

        return rows.map((row) => {
            if (!row.lotId || row.batch?.supplier?.origen !== PartnerOrigen.TEMPORAL) {
                return { ...row, containerNumber: null, remitoFecha: null };
            }
            const docs = docsByKey.get(`${row.itemId}::${row.lotId}`) || [];
            const containers = Array.from(
                new Set(docs.map((d) => this.extractContainerNumber(d.numero)).filter((c): c is string => Boolean(c))),
            );
            const firstDoc = docs[0] || null;
            return {
                ...row,
                containerNumber: containers.length > 0 ? containers.join(', ') : null,
                remitoFecha: firstDoc ? this.formatDateOnly(firstDoc.fecha) : null,
            };
        });
    }

    private async enrichWithRemitoAndImportaciones(rows: StockBalanceEntity[]): Promise<any[]> {
        if (rows.length === 0) return [];

        const lotIds = Array.from(new Set(rows.map(r => r.lotId).filter((id): id is string => Boolean(id))));
        const itemIdsNoLot = Array.from(new Set(rows.filter(r => !r.lotId).map(r => r.itemId).filter(Boolean)));

        const docsByKey = new Map<string, Map<string, DocumentoEntity>>();

        const registerMovs = (movs: MovimientoEntity[]) => {
            for (const mov of movs) {
                if (!mov.documento) continue;
                const key = `${mov.itemId}::${mov.lotId ?? 'SIN_LOTE'}`;
                let docMap = docsByKey.get(key);
                if (!docMap) {
                    docMap = new Map();
                    docsByKey.set(key, docMap);
                }
                if (!docMap.has(mov.documento.id)) {
                    docMap.set(mov.documento.id, mov.documento);
                }
            }
        };

        if (lotIds.length > 0) {
            const movsWithLot = await this.movRepo
                .createQueryBuilder('mov')
                .innerJoinAndSelect('mov.documento', 'doc')
                .leftJoinAndSelect('doc.partner', 'partner')
                .where('mov.tipo = :tipo', { tipo: TipoMovimiento.REMITO_ENTRADA })
                .andWhere('mov.status = :movStatus', { movStatus: MovimientoStatus.ACTIVO })
                .andWhere('doc.tipo = :docTipo', { docTipo: TipoDocumento.REMITO_ENTRADA })
                .andWhere('doc.status = :docStatus', { docStatus: DocumentoStatus.ACTIVO })
                .andWhere('mov.lotId IN (:...lotIds)', { lotIds })
                .orderBy('doc.fecha', 'DESC')
                .addOrderBy('doc.createdAt', 'DESC')
                .getMany();
            registerMovs(movsWithLot);
        }

        if (itemIdsNoLot.length > 0) {
            const movsNoLot = await this.movRepo
                .createQueryBuilder('mov')
                .innerJoinAndSelect('mov.documento', 'doc')
                .leftJoinAndSelect('doc.partner', 'partner')
                .where('mov.tipo = :tipo', { tipo: TipoMovimiento.REMITO_ENTRADA })
                .andWhere('mov.status = :movStatus', { movStatus: MovimientoStatus.ACTIVO })
                .andWhere('doc.tipo = :docTipo', { docTipo: TipoDocumento.REMITO_ENTRADA })
                .andWhere('doc.status = :docStatus', { docStatus: DocumentoStatus.ACTIVO })
                .andWhere('mov.lotId IS NULL')
                .andWhere('mov.itemId IN (:...itemIds)', { itemIds: itemIdsNoLot })
                .orderBy('doc.fecha', 'DESC')
                .addOrderBy('doc.createdAt', 'DESC')
                .getMany();
            registerMovs(movsNoLot);
        }

        const temporalDocIdsSet = new Set<string>();
        for (const docMap of docsByKey.values()) {
            for (const doc of docMap.values()) {
                if (doc.partner?.origen === PartnerOrigen.TEMPORAL) {
                    temporalDocIdsSet.add(doc.id);
                }
            }
        }

        const excludedDocPosSet = new Set<string>();
        const temporalDocIds = Array.from(temporalDocIdsSet);
        if (temporalDocIds.length > 0) {
            const excluidas = await this.excluidaRepo.find({
                where: { documentoId: In(temporalDocIds) },
                select: ['documentoId', 'posicionId'],
            });
            for (const ex of excluidas) {
                excludedDocPosSet.add(`${ex.documentoId}::${ex.posicionId}`);
            }
        }

        return rows.map((row) => {
            const key = `${row.itemId}::${row.lotId ?? 'SIN_LOTE'}`;
            const docMap = docsByKey.get(key);
            const docs = docMap ? Array.from(docMap.values()) : [];

            const remitoNumeros = Array.from(new Set(docs.map(d => d.numero).filter(Boolean)));
            const remitoNumero = remitoNumeros.length > 0 ? remitoNumeros.join(', ') : null;

            const temporalDocs = docs.filter(d => d.partner?.origen === PartnerOrigen.TEMPORAL);
            const visibleEnImportaciones = temporalDocs.some(
                (doc) => !excludedDocPosSet.has(`${doc.id}::${row.posicionId}`)
            );
            const containers = Array.from(
                new Set(
                    temporalDocs
                        .map((d) => this.extractContainerNumber(d.numero))
                        .filter((c): c is string => Boolean(c)),
                ),
            );
            const oldestTemporalDoc = temporalDocs.length > 0 ? temporalDocs[temporalDocs.length - 1] : null;

            return {
                ...row,
                remitoNumero,
                visibleEnImportaciones,
                containerNumber: containers.length > 0 ? containers.join(', ') : null,
                remitoFecha: oldestTemporalDoc ? this.formatDateOnly(oldestTemporalDoc.fecha) : null,
            };
        });
    }

    async exportStock(filters: any, user?: any): Promise<Buffer> {
        const data = await this.findAll({ ...filters, limit: undefined, includeRemitoInfo: true }, user);

        const rows = data.map(entry => ({
            'Código': entry.batch?.item?.codigoInterno || '',
            'Material': entry.batch?.item?.descripcion || '',
            'Categoría': entry.batch?.item?.category?.nombre || entry.batch?.item?.categoria || '',
            'Lote/Partida': entry.batch?.lotNumber || '',
            'Nro. Remito': entry.remitoNumero || '—',
            'Visible en Importaciones': entry.visibleEnImportaciones ? 'Sí' : 'No',
            'Depósito': entry.posicion?.depot?.nombre || '',
            'Posición': entry.posicion?.codigo || '',
            'Kilos': Number(entry.qtyPrincipal || 0),
            'Unidades': Number(entry.qtySecundaria || 0),
            'Proveedor': entry.batch?.supplier?.name || '',
            'Obs. Partida': entry.batch?.observaciones || '',
        }));

        const wb = XLSX.utils.book_new();
        const ws = XLSX.utils.json_to_sheet(rows);
        
        // Auto-size columns (basic)
        const colWidths = [
            { wch: 15 }, // Código
            { wch: 40 }, // Material
            { wch: 20 }, // Categoría
            { wch: 15 }, // Lote
            { wch: 20 }, // Nro. Remito
            { wch: 24 }, // Visible en Importaciones
            { wch: 20 }, // Depósito
            { wch: 10 }, // Posición
            { wch: 12 }, // Kilos
            { wch: 12 }, // Unidades
            { wch: 25 }, // Proveedor
            { wch: 40 }, // Obs
        ];
        ws['!cols'] = colWidths;

        XLSX.utils.book_append_sheet(wb, ws, 'Stock');
        
        const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
        return buffer;
    }

    async getAlerts(user?: any, all: boolean = false): Promise<any[]> {
        const isAdmin = user?.role?.toUpperCase() === 'ADMIN';
        const allowed = user?.allowedDepotIds || [];

        const items = await this.itemRepo.find({ 
            where: { activo: true },
            relations: ['category']
        });

        const itemsWithMin = items.filter(i => i.stockMinimo !== null && i.stockMinimo !== undefined && Number(i.stockMinimo) >= 0);
        if (itemsWithMin.length === 0) return [];

        const itemIds = itemsWithMin.map(i => i.id);

        const whereCondition: any = { itemId: In(itemIds) };
        if (!isAdmin && allowed.length > 0) {
            whereCondition.depositoId = In(allowed);
        }

        const allBalances = await this.stockRepo.find({ where: whereCondition });

        const totalsByItem = new Map<string, number>();
        for (const b of allBalances) {
            totalsByItem.set(b.itemId, (totalsByItem.get(b.itemId) || 0) + Number(b.qtyPrincipal));
        }

        const alerts = [];
        for (const item of itemsWithMin) {
            const total = totalsByItem.get(item.id) || 0;
            const min = Number(item.stockMinimo);
            const isIgnored = Boolean(item.meta?.ignorarStockMinimo);
            const isUnderMin = total < min;
            const isNearMin = !isUnderMin && total <= min * 1.25;

            // If not all, return only active critical alerts (not ignored and below minimum)
            if (!all && (!isUnderMin || isIgnored)) {
                continue;
            }

            let status: 'RED' | 'YELLOW' | 'GREEN' = 'GREEN';
            if (isIgnored) {
                status = 'GREEN';
            } else if (isUnderMin) {
                status = 'RED';
            } else if (isNearMin) {
                status = 'YELLOW';
            }

            alerts.push({
                itemId: item.id,
                codigoInterno: item.codigoInterno,
                descripcion: item.descripcion,
                categoria: item.category?.nombre || (item as any).categoria || null,
                categoryId: item.categoryId || null,
                rotacion: item.rotacion,
                stockActual: total,
                stockMinimo: min,
                stockMaximo: item.stockMaximo !== null ? Number(item.stockMaximo) : null,
                deficit: min - total,
                depositoId: item.category?.depositoId || null,
                meta: item.meta || {},
                ignorarStockMinimo: isIgnored,
                status,
            });
        }
        return alerts;
    }

    async getDashboardCompras(user?: any): Promise<any[]> {
        const isAdmin = user?.role?.toUpperCase() === 'ADMIN';
        const allowed = user?.allowedDepotIds || [];

        const items = await this.itemRepo.find({
            where: [
                { rotacion: RotacionType.ALTA, activo: true },
                { rotacion: RotacionType.MEDIA, activo: true },
            ],
            relations: ['category']
        });

        if (items.length === 0) return [];

        const itemIds = items.map(i => i.id);

        const whereCondition: any = { itemId: In(itemIds) };
        if (!isAdmin && allowed.length > 0) {
            whereCondition.depositoId = In(allowed);
        }

        const allBalances = await this.stockRepo.find({ where: whereCondition });

        const totalsByItem = new Map<string, number>();
        for (const b of allBalances) {
            totalsByItem.set(b.itemId, (totalsByItem.get(b.itemId) || 0) + Number(b.qtyPrincipal));
        }

        const result = items.map(item => {
            const total = totalsByItem.get(item.id) || 0;
            return {
                itemId: item.id,
                codigoInterno: item.codigoInterno,
                descripcion: item.descripcion,
                categoria: item.category?.nombre || (item as any).categoria || null,
                rotacion: item.rotacion,
                stockActual: total,
                stockMinimo: item.stockMinimo,
                enAlerta: item.stockMinimo ? total < Number(item.stockMinimo) : false,
                depositoId: item.category?.depositoId || null,
            };
        });

        return result.sort((a, b) => a.descripcion.localeCompare(b.descripcion));
    }

    async adjust(dto: {
        depositoId: string;
        posicionId: string;
        itemId: string;
        lotId: string;
        qtyPrincipal: number;
        qtySecundaria?: number | null;
        fecha: string;
        user?: any;
        observaciones?: string | null;
    }): Promise<void> {
        if (!this.isAllowed(dto.user, dto.depositoId)) {
            throw new BadRequestException('No tienes permiso para operar en este depósito');
        }

        await this.dataSource.transaction(async (manager: EntityManager) => {
            const bal = await manager.findOne(StockBalanceEntity, {
                where: { depositoId: dto.depositoId, posicionId: dto.posicionId, itemId: dto.itemId, lotId: dto.lotId },
            });
            if (!bal) throw new NotFoundException('Registro de stock no encontrado');

            if (dto.qtyPrincipal < 0 && Number(bal.qtyPrincipal) + dto.qtyPrincipal < 0) {
                throw new BadRequestException('El ajuste dejaría cantidades principales negativas');
            }
            if (dto.qtySecundaria != null && dto.qtySecundaria < 0 && Number(bal.qtySecundaria ?? 0) + dto.qtySecundaria < 0) {
                throw new BadRequestException('El ajuste dejaría cantidades secundarias negativas');
            }

            const deltaP = Number(dto.qtyPrincipal || 0);
            const deltaS = dto.qtySecundaria != null ? Number(dto.qtySecundaria) : 0;

            if (deltaP === 0 && deltaS === 0) {
                throw new BadRequestException('El ajuste no puede ser cero en ambas cantidades.');
            }

            const basePayload = {
                depositoId: dto.depositoId,
                posicionId: dto.posicionId,
                itemId: dto.itemId,
                lotId: dto.lotId,
                fecha: dto.fecha,
                userId: dto.user?.sub || dto.user?.id || null,
                observaciones: dto.observaciones ?? null,
            };

            if ((deltaP > 0 && deltaS < 0) || (deltaP < 0 && deltaS > 0)) {
                // Signos opuestos: dividir en dos movimientos atómicos para no invertir el signo de qtySecundaria
                await this.movimientosService.registrar({
                    ...basePayload,
                    tipo: TipoMovimiento.AJUSTE_SUMA,
                    qtyPrincipal: deltaP > 0 ? deltaP : 0,
                    qtySecundaria: deltaS > 0 ? deltaS : null,
                }, manager);

                await this.movimientosService.registrar({
                    ...basePayload,
                    tipo: TipoMovimiento.AJUSTE_RESTA,
                    qtyPrincipal: deltaP < 0 ? Math.abs(deltaP) : 0,
                    qtySecundaria: deltaS < 0 ? Math.abs(deltaS) : null,
                }, manager);
            } else {
                const isSuma = deltaP > 0 || (deltaP === 0 && deltaS > 0);
                const tipo = isSuma ? TipoMovimiento.AJUSTE_SUMA : TipoMovimiento.AJUSTE_RESTA;

                await this.movimientosService.registrar({
                    ...basePayload,
                    tipo,
                    qtyPrincipal: Math.abs(deltaP),
                    qtySecundaria: dto.qtySecundaria != null ? Math.abs(deltaS) : null,
                }, manager);
            }
        });
    }

    async move(dto: {
        depositoId: string;
        posicionIdOrigen: string;
        posicionIdDestino: string;
        itemId: string;
        lotId: string;
        qtyPrincipal: number;
        qtySecundaria?: number | null;
        fecha: string;
        user?: any;
    }): Promise<void> {
        return this.bulkMove({
            items: [dto],
            fecha: dto.fecha,
            user: dto.user,
            observaciones: `Transferencia interna de ${dto.posicionIdOrigen} a ${dto.posicionIdDestino}`
        });
    }

    async bulkMove(dto: {
        items: {
            depositoId: string;
            posicionIdOrigen: string;
            posicionIdDestino: string;
            itemId: string;
            lotId: string;
            qtyPrincipal: number;
            qtySecundaria?: number | null;
        }[];
        fecha: string;
        user?: any;
        observaciones?: string;
    }): Promise<void> {
        if (!dto.items.length) return;

        await this.dataSource.transaction(async (manager: EntityManager) => {
            const docNum = `BK-${Date.now().toString().slice(-6)}`;
            const documento = manager.create(DocumentoEntity, {
                tipo: TipoDocumento.MOV_INTERNO,
                numero: docNum,
                fecha: dto.fecha,
                depositoId: dto.items[0].depositoId,
                userId: dto.user?.sub || dto.user?.id || null,
                observaciones: dto.observaciones || 'Transferencia grupal de mercadería',
                status: DocumentoStatus.ACTIVO,
            });
            const savedDoc = await manager.save(DocumentoEntity, documento);

            for (const item of dto.items) {
                if (item.posicionIdOrigen === item.posicionIdDestino) continue;
                const moveP = Number(item.qtyPrincipal || 0);
                const moveS = item.qtySecundaria != null ? Number(item.qtySecundaria) : null;
                if (moveP <= 0 && (moveS === null || moveS <= 0)) {
                    throw new BadRequestException(`La cantidad a trasladar para el ítem ${item.itemId} debe ser mayor a cero.`);
                }

                const origen = await manager.findOne(StockBalanceEntity, {
                    where: { posicionId: item.posicionIdOrigen, itemId: item.itemId, lotId: item.lotId },
                });
                if (!origen) throw new NotFoundException(`Balance de origen no encontrado para ítem ${item.itemId}`);

                if (!this.isAllowed(dto.user, origen.depositoId)) {
                    throw new BadRequestException(`Acceso denegado al depósito de origen ${origen.depositoId}`);
                }
                if (!this.isAllowed(dto.user, item.depositoId)) {
                    throw new BadRequestException(`Acceso denegado al depósito de destino ${item.depositoId}`);
                }

                if (Number(origen.qtyPrincipal) < moveP)
                    throw new BadRequestException(`Stock insuficiente para ítem ${item.itemId}: disponible ${origen.qtyPrincipal}`);
                if (moveS !== null && Number(origen.qtySecundaria ?? 0) < moveS)
                    throw new BadRequestException(`Cantidad secundaria insuficiente para ítem ${item.itemId}: disponible ${origen.qtySecundaria ?? 0}`);

                const baseMovimiento = {
                    itemId: item.itemId,
                    lotId: item.lotId,
                    supplierId: origen.supplierId,
                    qtyPrincipal: item.qtyPrincipal,
                    qtySecundaria: item.qtySecundaria ?? null,
                    fecha: dto.fecha,
                    userId: dto.user?.sub || dto.user?.id || null,
                    documentoId: savedDoc.id,
                    documentoNumero: savedDoc.numero,
                };

                await this.movimientosService.registrar({ 
                    ...baseMovimiento, 
                    depositoId: origen.depositoId, 
                    tipo: TipoMovimiento.AJUSTE_RESTA, 
                    posicionId: item.posicionIdOrigen, 
                    observaciones: 'Movimiento Interno (Salida)' 
                }, manager);

                await this.movimientosService.registrar({ 
                    ...baseMovimiento, 
                    depositoId: item.depositoId, 
                    tipo: TipoMovimiento.AJUSTE_SUMA, 
                    posicionId: item.posicionIdDestino, 
                    observaciones: 'Movimiento Interno (Entrada)' 
                }, manager);
            }
        });
    }

    async quickAdd(dto: {
        depositoId: string;
        posicionId: string;
        itemId: string;
        supplierId: string;
        lotNumber: string;
        qtyPrincipal: number;
        qtySecundaria?: number | null;
        fecha: string;
        user?: any;
    }): Promise<void> {
        if (dto.qtyPrincipal <= 0) throw new BadRequestException('La cantidad a agregar debe ser mayor a 0');
        if (!this.isAllowed(dto.user, dto.depositoId)) {
            throw new BadRequestException('Acceso denegado a este depósito');
        }

        const isQuarantine = await this.systemConfigService.isQuarantineEnabled();

        await this.dataSource.transaction(async (manager: EntityManager) => {
            let batch = await manager.findOne(BatchEntity, {
                where: { itemId: dto.itemId, supplierId: dto.supplierId, lotNumber: dto.lotNumber },
            });

            if (!batch) {
                batch = manager.create(BatchEntity, {
                    itemId: dto.itemId,
                    supplierId: dto.supplierId,
                    lotNumber: dto.lotNumber,
                    productionDate: null,
                    expirationDate: null,
                    qualityStatus: isQuarantine ? BatchQualityStatus.QUARANTINE : BatchQualityStatus.RELEASED,
                    inspectionStatus: BatchInspectionStatus.SIN_TESTEAR,
                    qualityTestedAt: null,
                    qualityTestedBy: null,
                });
                await manager.save(batch);
            }

            await this.movimientosService.registrar({
                tipo: TipoMovimiento.AJUSTE_SUMA,
                depositoId: dto.depositoId,
                posicionId: dto.posicionId,
                itemId: dto.itemId,
                lotId: batch.id,
                qtyPrincipal: dto.qtyPrincipal,
                qtySecundaria: dto.qtySecundaria ?? null,
                fecha: dto.fecha,
                userId: dto.user?.sub || dto.user?.id || null,
                observaciones: 'Adición Rápida Manual',
            }, manager);
        });
    }

    async deleteBalance(dto: {
        depositoId: string;
        posicionId: string;
        itemId: string;
        lotId: string;
        fecha: string;
        user?: any;
        observaciones?: string | null;
    }): Promise<void> {
        if (!dto.depositoId || !dto.posicionId || !dto.itemId || !dto.lotId) {
            throw new BadRequestException('Faltan datos obligatorios para identificar el registro de stock (depositoId, posicionId, itemId, lotId)');
        }

        if (!this.isAllowed(dto.user, dto.depositoId)) {
            throw new BadRequestException('Acceso denegado a este depósito');
        }
        await this.dataSource.transaction(async (manager: EntityManager) => {
            const bal = await manager.findOne(StockBalanceEntity, {
                where: { depositoId: dto.depositoId, posicionId: dto.posicionId, itemId: dto.itemId, lotId: dto.lotId },
            });
            if (!bal) throw new NotFoundException('Registro de stock no encontrado');

            const qtyPrincipalEliminada = Number(bal.qtyPrincipal);
            const qtySecundariaEliminada = bal.qtySecundaria != null ? Number(bal.qtySecundaria) : null;

            await this.movimientosService.registrar({
                tipo: TipoMovimiento.AJUSTE_RESTA,
                depositoId: dto.depositoId,
                posicionId: dto.posicionId,
                itemId: dto.itemId,
                lotId: dto.lotId,
                qtyPrincipal: qtyPrincipalEliminada,
                qtySecundaria: qtySecundariaEliminada,
                fecha: dto.fecha,
                userId: dto.user?.sub || dto.user?.id || null,
                observaciones: dto.observaciones ?? 'Eliminación manual de registro',
            }, manager);
        });
    }

    async deleteAllStockForItem(dto: {
        itemId: string;
        fecha: string;
        user?: any;
        observaciones?: string | null;
    }): Promise<void> {
        if (dto.user?.role?.toUpperCase() !== 'ADMIN') {
            throw new BadRequestException('Solo los administradores pueden realizar borrados masivos de material');
        }
        await this.dataSource.transaction(async (manager: EntityManager) => {
            const balances = await manager.find(StockBalanceEntity, {
                where: { itemId: dto.itemId },
            });

            if (balances.length === 0) {
                return; // Nada que eliminar
            }

            for (const bal of balances) {
                await this.movimientosService.registrar({
                    tipo: TipoMovimiento.AJUSTE_RESTA,
                    depositoId: bal.depositoId,
                    posicionId: bal.posicionId,
                    itemId: bal.itemId,
                    lotId: bal.lotId,
                    qtyPrincipal: Number(bal.qtyPrincipal),
                    qtySecundaria: bal.qtySecundaria != null ? Number(bal.qtySecundaria) : null,
                    fecha: dto.fecha,
                    userId: dto.user?.sub || dto.user?.id || null,
                    observaciones: dto.observaciones || 'Eliminación masiva de stock por material',
                }, manager);
            }
        });
    }

    // ─── Reassign batch number (smart merge/create) ─────────────────────────────

    async reassignBatch(dto: {
        depositoId: string;
        posicionId: string;
        itemId: string;
        currentLotId: string;
        newLotNumber: string;
        fecha: string;
        user?: any;
    }): Promise<{ action: 'merged' | 'created'; batchId: string }> {
        if (!this.isAllowed(dto.user, dto.depositoId)) {
            throw new BadRequestException('Acceso denegado a este depósito');
        }

        return this.dataSource.transaction(async (manager: EntityManager) => {
            // 1. Find current stock balance
            const currentBalance = await manager.findOne(StockBalanceEntity, {
                where: { depositoId: dto.depositoId, posicionId: dto.posicionId, itemId: dto.itemId, lotId: dto.currentLotId },
                relations: ['batch'],
            });
            if (!currentBalance) throw new NotFoundException('Registro de stock no encontrado');

            const currentBatch = currentBalance.batch;
            const qty = Number(currentBalance.qtyPrincipal);
            const qtySec = currentBalance.qtySecundaria != null ? Number(currentBalance.qtySecundaria) : null;

            // 2. Check if a batch with the new lot number already exists for this item+supplier
            const existingBatch = await manager.findOne(BatchEntity, {
                where: {
                    itemId: dto.itemId,
                    lotNumber: dto.newLotNumber,
                    ...(currentBatch.supplierId ? { supplierId: currentBatch.supplierId } : {})
                },
            });

            let targetBatchId: string;
            let action: 'merged' | 'created';

            if (existingBatch && existingBatch.id !== dto.currentLotId) {
                // Bloquear fusión entre lotes con distinto estado de calidad (evita saltar cuarentena/rechazo)
                if (currentBatch.qualityStatus !== existingBatch.qualityStatus) {
                    throw new BadRequestException(
                        `No se puede fusionar la partida "${currentBatch.lotNumber}" (${currentBatch.qualityStatus}) con "${existingBatch.lotNumber}" (${existingBatch.qualityStatus}) porque tienen distinto estado de Calidad.`
                    );
                }
                // MERGE into existing batch
                targetBatchId = existingBatch.id;
                action = 'merged';
            } else if (!existingBatch) {
                // CREATE new batch
                const newBatch = manager.create(BatchEntity, {
                    itemId: dto.itemId,
                    supplierId: currentBatch.supplierId,
                    lotNumber: dto.newLotNumber,
                    expirationDate: currentBatch.expirationDate,
                    productionDate: currentBatch.productionDate,
                    qualityStatus: currentBatch.qualityStatus,
                    inspectionStatus: currentBatch.inspectionStatus,
                    qualityChecks: currentBatch.qualityChecks,
                    qualityTestedAt: currentBatch.qualityTestedAt,
                    qualityTestedBy: currentBatch.qualityTestedBy,
                    qualityNotes: currentBatch.qualityNotes,
                });
                const saved = await manager.save(BatchEntity, newBatch);
                targetBatchId = saved.id;
                action = 'created';
            } else {
                // Same batch, just rename it
                currentBatch.lotNumber = dto.newLotNumber;
                await manager.save(BatchEntity, currentBatch);
                return { action: 'created' as const, batchId: currentBatch.id };
            }

            // 3. Log adjustment OUT from old batch
            await this.movimientosService.registrar({
                tipo: TipoMovimiento.AJUSTE_RESTA,
                depositoId: dto.depositoId,
                posicionId: dto.posicionId,
                itemId: dto.itemId,
                lotId: dto.currentLotId,
                qtyPrincipal: qty,
                qtySecundaria: qtySec,
                fecha: dto.fecha,
                userId: dto.user?.sub || dto.user?.id || null,
                observaciones: `Reasignación de partida: ${currentBatch.lotNumber} → ${dto.newLotNumber}`,
            }, manager);

            // 4. Log adjustment IN to new batch
            await this.movimientosService.registrar({
                tipo: TipoMovimiento.AJUSTE_SUMA,
                depositoId: dto.depositoId,
                posicionId: dto.posicionId,
                itemId: dto.itemId,
                lotId: targetBatchId,
                qtyPrincipal: qty,
                qtySecundaria: qtySec,
                fecha: dto.fecha,
                userId: dto.user?.sub || dto.user?.id || null,
                observaciones: `Reasignación de partida: ${currentBatch.lotNumber} → ${dto.newLotNumber}`,
            }, manager);

            // 5. Cleanup: if old batch has zero total stock, remove it
            const remainingStock = await manager.find(StockBalanceEntity, {
                where: { lotId: dto.currentLotId },
            });
            const totalRemaining = remainingStock.reduce((s, b) => s + Number(b.qtyPrincipal), 0);
            if (totalRemaining <= 0) {
                await manager.delete(StockBalanceEntity, { lotId: dto.currentLotId });
                // Don't delete the batch entity itself — it's referenced by historical movements
            }

            return { action, batchId: targetBatchId };
        });
    }

    // ─── Check if batch exists ────────────────────────────────────────────────────

    async checkBatchExists(itemId: string, lotNumber: string, supplierId?: string): Promise<{ exists: boolean; batchId?: string }> {
        const where: any = { itemId, lotNumber };
        if (supplierId) where.supplierId = supplierId;
        const batch = await this.batchRepo.findOne({ where });
        return batch ? { exists: true, batchId: batch.id } : { exists: false };
    }

    async updateBatchObservations(id: string, observaciones: string | null): Promise<void> {
        const batch = await this.batchRepo.findOneBy({ id });
        if (!batch) throw new NotFoundException('Partida no encontrada');
        batch.observaciones = observaciones;
        await this.batchRepo.save(batch);
    }
}
