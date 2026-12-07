import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In } from 'typeorm';
import {
    DocumentoEntity,
    TipoDocumento,
    DocumentoStatus,
} from '../../../warehouse/infrastructure/persistence/entities/documento.entity';
import {
    MovimientoEntity,
    TipoMovimiento,
    MovimientoStatus,
} from '../../../warehouse/infrastructure/persistence/entities/movimiento.entity';
import { StockBalanceEntity } from '../../../warehouse/infrastructure/persistence/entities/stock-balance.entity';
import { PositionEntity } from '../../../warehouse/infrastructure/persistence/entities/depot.entity';
import {
    PartnerEntity,
    PartnerOrigen,
    PartnerType,
} from '../../../config/infrastructure/persistence/entities/partner.entity';
import { ImportacionPosicionExcluidaEntity } from '../../infrastructure/persistence/entities/importacion-posicion-excluida.entity';

export type EstadoPartidaImportacion = 'EN_STOCK' | 'EN_CONSUMO' | 'CONSUMIDA';
export type EstadoRemitoImportacion = 'EN_STOCK' | 'EN_CONSUMO' | 'CONSUMIDO';

export interface PosicionPartidaDto {
    posicionId: string;
    posicionCodigo: string;
    posicionCategoria: string | null;
    depositoId: string;
    depositoNombre: string;
    kilos: number;
    unidades: number;
    excluida: boolean;
}

export interface PartidaImportacionDto {
    key: string;
    itemId: string;
    codigoInterno: string;
    descripcion: string;
    categoria: string | null;
    unidadPrincipal: string;
    lotId: string | null;
    lotNumber: string;
    kilosRemito: number;
    kilosActuales: number;
    kilosVisibles: number;
    kilosExcluidos: number;
    kilosConsumidos: number;
    porcentajeConsumido: number;
    estado: EstadoPartidaImportacion;
    posiciones: PosicionPartidaDto[];
}

export interface PosicionDistribucionDto {
    posicionId: string;
    posicionCodigo: string;
    posicionCategoria: string | null;
    depositoId: string;
    depositoNombre: string;
    kilos: number;
    unidades: number;
    excluida: boolean;
    excluidaAt: string | null;
    motivo: string | null;
    partidasCount: number;
    partidas: {
        lotId: string | null;
        lotNumber: string;
        itemId: string;
        codigoInterno: string;
        descripcion: string;
        kilos: number;
    }[];
}

export interface RemitoImportacionResumenDto {
    id: string;
    numero: string;
    fecha: string;
    observaciones: string | null;
    createdAt: Date;
    partner: {
        id: string;
        name: string;
        taxId: string | null;
        origen: PartnerOrigen;
    } | null;
    deposito: {
        id: string;
        nombre: string;
    } | null;
    estado: EstadoRemitoImportacion;
    vigente: boolean;
    kilosRemito: number;
    kilosActuales: number;
    kilosVisibles: number;
    kilosExcluidos: number;
    kilosConsumidos: number;
    porcentajeConsumido: number;
    partidasTotal: number;
    partidasEnStock: number;
    partidasEnConsumo: number;
    partidasConsumidas: number;
    posicionesTotal: number;
    posicionesVisibles: number;
    posicionesExcluidas: number;
    materialesResumen: string[];
}

export interface RemitoImportacionDetalleDto extends RemitoImportacionResumenDto {
    partidas: PartidaImportacionDto[];
    posiciones: PosicionDistribucionDto[];
}

const EPS = 0.005;

const round3 = (n: number) => Math.round((Number(n) || 0) * 1000) / 1000;
const round1 = (n: number) => Math.round((Number(n) || 0) * 10) / 10;

@Injectable()
export class ImportacionesService {
    constructor(
        @InjectRepository(DocumentoEntity)
        private readonly docRepo: Repository<DocumentoEntity>,
        @InjectRepository(MovimientoEntity)
        private readonly movRepo: Repository<MovimientoEntity>,
        @InjectRepository(StockBalanceEntity)
        private readonly stockRepo: Repository<StockBalanceEntity>,
        @InjectRepository(PositionEntity)
        private readonly posRepo: Repository<PositionEntity>,
        @InjectRepository(PartnerEntity)
        private readonly partnerRepo: Repository<PartnerEntity>,
        @InjectRepository(ImportacionPosicionExcluidaEntity)
        private readonly excluidaRepo: Repository<ImportacionPosicionExcluidaEntity>,
    ) {}

    private computeRemitoMetrics(
        doc: DocumentoEntity,
        lines: MovimientoEntity[],
        balancesByKey: Map<string, StockBalanceEntity[]>,
        excluidasMap: Map<string, ImportacionPosicionExcluidaEntity>,
    ): {
        summary: RemitoImportacionResumenDto;
        partidas: PartidaImportacionDto[];
        posiciones: PosicionDistribucionDto[];
    } {
        // 1. Agrupar líneas del remito por (itemId, lotId) -> Partidas
        const partidaMap = new Map<
            string,
            {
                key: string;
                itemId: string;
                codigoInterno: string;
                descripcion: string;
                categoria: string | null;
                unidadPrincipal: string;
                lotId: string | null;
                lotNumber: string;
                kilosRemito: number;
            }
        >();

        for (const line of lines) {
            const key = `${line.itemId}::${line.lotId ?? 'SIN_LOTE'}`;
            const existing = partidaMap.get(key);
            const qty = Number(line.qtyPrincipal || 0);
            if (existing) {
                existing.kilosRemito = round3(existing.kilosRemito + qty);
            } else {
                partidaMap.set(key, {
                    key,
                    itemId: line.itemId,
                    codigoInterno: line.item?.codigoInterno || '—',
                    descripcion: line.item?.descripcion || 'Material sin descripción',
                    categoria: line.item?.category?.nombre || (line.item as any)?.categoria || null,
                    unidadPrincipal: line.item?.unidadPrincipal || 'KG',
                    lotId: line.lotId ?? null,
                    lotNumber: line.batch?.lotNumber || 'Sin lote',
                    kilosRemito: round3(qty),
                });
            }
        }

        // 2. Calcular estado y distribución de cada partida y agrupar por posición
        const posAccMap = new Map<string, PosicionDistribucionDto>();
        const partidas: PartidaImportacionDto[] = [];

        let kilosRemitoTotal = 0;
        let kilosActualesTotal = 0;
        let kilosVisiblesTotal = 0;
        let partidasEnStock = 0;
        let partidasEnConsumo = 0;
        let partidasConsumidas = 0;
        const materialesSet = new Set<string>();

        for (const p of partidaMap.values()) {
            materialesSet.add(p.descripcion);
            const balances = balancesByKey.get(p.key) || [];

            let pActuales = 0;
            let pVisibles = 0;
            const pPosiciones: PosicionPartidaDto[] = [];

            for (const b of balances) {
                const kg = round3(Number(b.qtyPrincipal || 0));
                if (kg <= 0) continue;
                const un = round3(Number(b.qtySecundaria || 0));
                const excl = excluidasMap.get(b.posicionId);
                const isExcluida = Boolean(excl);

                pActuales = round3(pActuales + kg);
                if (!isExcluida) {
                    pVisibles = round3(pVisibles + kg);
                }

                const posCodigo = b.posicion?.codigo || 'Sin código';
                const posCat = b.posicion?.categoria || null;
                const depId = b.depositoId || b.posicion?.depositoId || '';
                const depNombre = b.deposito?.nombre || b.posicion?.depot?.nombre || 'Depósito';

                pPosiciones.push({
                    posicionId: b.posicionId,
                    posicionCodigo: posCodigo,
                    posicionCategoria: posCat,
                    depositoId: depId,
                    depositoNombre: depNombre,
                    kilos: kg,
                    unidades: un,
                    excluida: isExcluida,
                });

                let posGroup = posAccMap.get(b.posicionId);
                if (!posGroup) {
                    posGroup = {
                        posicionId: b.posicionId,
                        posicionCodigo: posCodigo,
                        posicionCategoria: posCat,
                        depositoId: depId,
                        depositoNombre: depNombre,
                        kilos: 0,
                        unidades: 0,
                        excluida: isExcluida,
                        excluidaAt: excl?.createdAt ? excl.createdAt.toISOString() : null,
                        motivo: excl?.motivo ?? null,
                        partidasCount: 0,
                        partidas: [],
                    };
                    posAccMap.set(b.posicionId, posGroup);
                }
                posGroup.kilos = round3(posGroup.kilos + kg);
                posGroup.unidades = round3(posGroup.unidades + un);
                posGroup.partidas.push({
                    lotId: p.lotId,
                    lotNumber: p.lotNumber,
                    itemId: p.itemId,
                    codigoInterno: p.codigoInterno,
                    descripcion: p.descripcion,
                    kilos: kg,
                });
                posGroup.partidasCount = posGroup.partidas.length;
            }

            pPosiciones.sort((a, b) => b.kilos - a.kilos);

            const pExcluidos = round3(Math.max(0, pActuales - pVisibles));
            const pConsumidos = round3(Math.max(0, p.kilosRemito - pVisibles));
            const pct =
                p.kilosRemito > 0
                    ? round1(Math.min(100, Math.max(0, (pConsumidos / p.kilosRemito) * 100)))
                    : 0;

            let estado: EstadoPartidaImportacion;
            if (pVisibles <= EPS) {
                estado = 'CONSUMIDA';
                partidasConsumidas++;
            } else if (pActuales >= p.kilosRemito - EPS && pVisibles >= p.kilosRemito - EPS) {
                estado = 'EN_STOCK';
                partidasEnStock++;
            } else {
                estado = 'EN_CONSUMO';
                partidasEnConsumo++;
            }

            kilosRemitoTotal = round3(kilosRemitoTotal + p.kilosRemito);
            kilosActualesTotal = round3(kilosActualesTotal + pActuales);
            kilosVisiblesTotal = round3(kilosVisiblesTotal + pVisibles);

            partidas.push({
                ...p,
                kilosActuales: pActuales,
                kilosVisibles: pVisibles,
                kilosExcluidos: pExcluidos,
                kilosConsumidos: pConsumidos,
                porcentajeConsumido: pct,
                estado,
                posiciones: pPosiciones,
            });
        }

        // Incluir también posiciones excluidas que hoy tengan 0 kg, para que el usuario pueda verlas/restaurarlas si quiere
        for (const [posId, excl] of excluidasMap.entries()) {
            if (!posAccMap.has(posId) && excl.posicion) {
                posAccMap.set(posId, {
                    posicionId: posId,
                    posicionCodigo: excl.posicion.codigo || 'Sin código',
                    posicionCategoria: excl.posicion.categoria || null,
                    depositoId: excl.posicion.depositoId || '',
                    depositoNombre: excl.posicion.depot?.nombre || 'Depósito',
                    kilos: 0,
                    unidades: 0,
                    excluida: true,
                    excluidaAt: excl.createdAt ? excl.createdAt.toISOString() : null,
                    motivo: excl.motivo ?? null,
                    partidasCount: 0,
                    partidas: [],
                });
            }
        }

        const posiciones = Array.from(posAccMap.values()).sort((a, b) => {
            if (a.excluida !== b.excluida) return a.excluida ? 1 : -1;
            return b.kilos - a.kilos;
        });

        // Ordenar partidas: EN_CONSUMO primero, luego EN_STOCK, luego CONSUMIDA
        const estadoOrder: Record<EstadoPartidaImportacion, number> = {
            EN_CONSUMO: 0,
            EN_STOCK: 1,
            CONSUMIDA: 2,
        };
        partidas.sort((a, b) => {
            const diff = estadoOrder[a.estado] - estadoOrder[b.estado];
            if (diff !== 0) return diff;
            return a.lotNumber.localeCompare(b.lotNumber);
        });

        const kilosExcluidosTotal = round3(Math.max(0, kilosActualesTotal - kilosVisiblesTotal));
        const kilosConsumidosTotal = round3(Math.max(0, kilosRemitoTotal - kilosVisiblesTotal));
        const pctTotal =
            kilosRemitoTotal > 0
                ? round1(Math.min(100, Math.max(0, (kilosConsumidosTotal / kilosRemitoTotal) * 100)))
                : 0;

        let estadoRemito: EstadoRemitoImportacion;
        if (partidas.length > 0 && (kilosVisiblesTotal <= EPS || partidasConsumidas === partidas.length)) {
            estadoRemito = 'CONSUMIDO';
        } else if (partidas.length > 0 && partidasConsumidas === 0 && partidasEnConsumo === 0) {
            estadoRemito = 'EN_STOCK';
        } else if (partidas.length === 0) {
            estadoRemito = 'CONSUMIDO';
        } else {
            estadoRemito = 'EN_CONSUMO';
        }

        const posicionesActivas = posiciones.filter((p) => p.kilos > 0 || p.excluida);
        const posicionesExcluidasCount = posicionesActivas.filter((p) => p.excluida).length;
        const posicionesVisiblesCount = posicionesActivas.filter((p) => !p.excluida && p.kilos > 0).length;

        const summary: RemitoImportacionResumenDto = {
            id: doc.id,
            numero: doc.numero,
            fecha: doc.fecha,
            observaciones: doc.observaciones ?? null,
            createdAt: doc.createdAt,
            partner: doc.partner
                ? {
                      id: doc.partner.id,
                      name: doc.partner.name,
                      taxId: doc.partner.taxId ?? null,
                      origen: doc.partner.origen || PartnerOrigen.NACIONAL,
                  }
                : null,
            deposito: doc.deposito
                ? {
                      id: doc.deposito.id,
                      nombre: doc.deposito.nombre,
                  }
                : null,
            estado: estadoRemito,
            vigente: estadoRemito !== 'CONSUMIDO',
            kilosRemito: kilosRemitoTotal,
            kilosActuales: kilosActualesTotal,
            kilosVisibles: kilosVisiblesTotal,
            kilosExcluidos: kilosExcluidosTotal,
            kilosConsumidos: kilosConsumidosTotal,
            porcentajeConsumido: pctTotal,
            partidasTotal: partidas.length,
            partidasEnStock,
            partidasEnConsumo,
            partidasConsumidas,
            posicionesTotal: posicionesActivas.length,
            posicionesVisibles: posicionesVisiblesCount,
            posicionesExcluidas: posicionesExcluidasCount,
            materialesResumen: Array.from(materialesSet).slice(0, 4),
        };

        return { summary, partidas, posiciones };
    }

    async getRemitos(filters: {
        partnerId?: string;
        estado?: string;
        fechaDesde?: string;
        fechaHasta?: string;
        q?: string;
    }) {
        const qb = this.docRepo
            .createQueryBuilder('doc')
            .innerJoinAndSelect('doc.partner', 'partner')
            .leftJoinAndSelect('doc.deposito', 'deposito')
            .where('doc.tipo = :tipo', { tipo: TipoDocumento.REMITO_ENTRADA })
            .andWhere('doc.status = :status', { status: DocumentoStatus.ACTIVO })
            .andWhere('partner.origen = :origen', { origen: PartnerOrigen.TEMPORAL })
            .orderBy('doc.fecha', 'DESC')
            .addOrderBy('doc.createdAt', 'DESC');

        if (filters.partnerId) {
            qb.andWhere('doc.partnerId = :partnerId', { partnerId: filters.partnerId });
        }
        if (filters.fechaDesde) {
            qb.andWhere('doc.fecha >= :fechaDesde', { fechaDesde: filters.fechaDesde });
        }
        if (filters.fechaHasta) {
            qb.andWhere('doc.fecha <= :fechaHasta', { fechaHasta: filters.fechaHasta });
        }

        const docs = await qb.getMany();
        if (docs.length === 0) {
            return {
                remitos: [] as RemitoImportacionResumenDto[],
                resumen: {
                    totalRemitos: 0,
                    vigentes: 0,
                    enStock: 0,
                    enConsumo: 0,
                    consumidos: 0,
                    kilosRemitoVigentes: 0,
                    kilosActualesVigentes: 0,
                    kilosVisiblesVigentes: 0,
                    kilosExcluidosVigentes: 0,
                },
            };
        }

        const docIds = docs.map((d) => d.id);

        // Cargar todas las líneas de entrada activas de estos remitos
        const allLines = await this.movRepo.find({
            where: {
                documentoId: In(docIds),
                tipo: TipoMovimiento.REMITO_ENTRADA,
                status: MovimientoStatus.ACTIVO,
            },
            relations: ['item', 'item.category', 'batch'],
        });

        const linesByDoc = new Map<string, MovimientoEntity[]>();
        const lotIdsSet = new Set<string>();
        const itemIdsWithoutLotSet = new Set<string>();

        for (const line of allLines) {
            if (!line.documentoId) continue;
            const list = linesByDoc.get(line.documentoId) || [];
            list.push(line);
            linesByDoc.set(line.documentoId, list);

            if (line.lotId) {
                lotIdsSet.add(line.lotId);
            } else {
                itemIdsWithoutLotSet.add(line.itemId);
            }
        }

        // Cargar balances de stock actuales (> 0) para los lotes involucrados
        const balancesByKey = new Map<string, StockBalanceEntity[]>();
        const lotIds = Array.from(lotIdsSet);
        if (lotIds.length > 0) {
            const stockRows = await this.stockRepo
                .createQueryBuilder('sb')
                .leftJoinAndSelect('sb.posicion', 'pos')
                .leftJoinAndSelect('pos.depot', 'posDepot')
                .leftJoinAndSelect('sb.deposito', 'depot')
                .where('sb.qtyPrincipal > 0')
                .andWhere('sb.lotId IN (:...lotIds)', { lotIds })
                .getMany();

            for (const row of stockRows) {
                const key = `${row.itemId}::${row.lotId ?? 'SIN_LOTE'}`;
                const arr = balancesByKey.get(key) || [];
                arr.push(row);
                balancesByKey.set(key, arr);
            }
        }

        const itemIdsNoLot = Array.from(itemIdsWithoutLotSet);
        if (itemIdsNoLot.length > 0) {
            const stockRowsNoLot = await this.stockRepo
                .createQueryBuilder('sb')
                .leftJoinAndSelect('sb.posicion', 'pos')
                .leftJoinAndSelect('pos.depot', 'posDepot')
                .leftJoinAndSelect('sb.deposito', 'depot')
                .where('sb.qtyPrincipal > 0')
                .andWhere('sb.lotId IS NULL')
                .andWhere('sb.itemId IN (:...itemIds)', { itemIds: itemIdsNoLot })
                .getMany();

            for (const row of stockRowsNoLot) {
                const key = `${row.itemId}::SIN_LOTE`;
                const arr = balancesByKey.get(key) || [];
                arr.push(row);
                balancesByKey.set(key, arr);
            }
        }

        // Cargar posiciones excluidas de todos los remitos
        const allExcluidas = await this.excluidaRepo.find({
            where: { documentoId: In(docIds) },
            relations: ['posicion', 'posicion.depot'],
        });

        const excluidasByDoc = new Map<string, Map<string, ImportacionPosicionExcluidaEntity>>();
        for (const ex of allExcluidas) {
            let map = excluidasByDoc.get(ex.documentoId);
            if (!map) {
                map = new Map();
                excluidasByDoc.set(ex.documentoId, map);
            }
            map.set(ex.posicionId, ex);
        }

        const allComputed = docs.map((doc) => {
            const docLines = linesByDoc.get(doc.id) || [];
            const docExcl = excluidasByDoc.get(doc.id) || new Map();
            return this.computeRemitoMetrics(doc, docLines, balancesByKey, docExcl);
        });

        // Resumen global (antes de filtrar por estado para que los KPIs muestren el panorama completo)
        const resumen = {
            totalRemitos: allComputed.length,
            vigentes: 0,
            enStock: 0,
            enConsumo: 0,
            consumidos: 0,
            kilosRemitoVigentes: 0,
            kilosActualesVigentes: 0,
            kilosVisiblesVigentes: 0,
            kilosExcluidosVigentes: 0,
        };

        for (const item of allComputed) {
            const s = item.summary;
            if (s.estado === 'EN_STOCK') {
                resumen.enStock++;
                resumen.vigentes++;
            } else if (s.estado === 'EN_CONSUMO') {
                resumen.enConsumo++;
                resumen.vigentes++;
            } else {
                resumen.consumidos++;
            }

            if (s.vigente) {
                resumen.kilosRemitoVigentes = round3(resumen.kilosRemitoVigentes + s.kilosRemito);
                resumen.kilosActualesVigentes = round3(resumen.kilosActualesVigentes + s.kilosActuales);
                resumen.kilosVisiblesVigentes = round3(resumen.kilosVisiblesVigentes + s.kilosVisibles);
                resumen.kilosExcluidosVigentes = round3(resumen.kilosExcluidosVigentes + s.kilosExcluidos);
            }
        }

        // Aplicar filtros de estado y búsqueda de texto (remito, proveedor, lote, material)
        let filtered = allComputed;

        if (filters.estado && filters.estado !== 'TODOS') {
            if (filters.estado === 'VIGENTES') {
                filtered = filtered.filter((x) => x.summary.vigente);
            } else {
                filtered = filtered.filter((x) => x.summary.estado === filters.estado);
            }
        }

        if (filters.q && filters.q.trim()) {
            const tokens = filters.q
                .normalize('NFD')
                .replace(/[\u0300-\u036f]/g, '')
                .toLowerCase()
                .trim()
                .split(/\s+/);

            filtered = filtered.filter((x) => {
                const haystack = [
                    x.summary.numero,
                    x.summary.partner?.name || '',
                    x.summary.deposito?.nombre || '',
                    x.summary.observaciones || '',
                    ...x.partidas.map((p) => `${p.lotNumber} ${p.codigoInterno} ${p.descripcion}`),
                ]
                    .join(' ')
                    .normalize('NFD')
                    .replace(/[\u0300-\u036f]/g, '')
                    .toLowerCase();

                return tokens.every((t) => haystack.includes(t));
            });
        }

        return {
            remitos: filtered.map((x) => x.summary),
            resumen,
        };
    }

    async getRemitoDetalle(documentoId: string): Promise<RemitoImportacionDetalleDto> {
        const doc = await this.docRepo.findOne({
            where: { id: documentoId, tipo: TipoDocumento.REMITO_ENTRADA },
            relations: ['partner', 'deposito'],
        });
        if (!doc) {
            throw new NotFoundException(`Remito ${documentoId} no encontrado`);
        }

        const lines = await this.movRepo.find({
            where: {
                documentoId: doc.id,
                tipo: TipoMovimiento.REMITO_ENTRADA,
                status: MovimientoStatus.ACTIVO,
            },
            relations: ['item', 'item.category', 'batch'],
        });

        const lotIds = Array.from(new Set(lines.map((l) => l.lotId).filter(Boolean) as string[]));
        const itemIdsNoLot = Array.from(new Set(lines.filter((l) => !l.lotId).map((l) => l.itemId)));

        const balancesByKey = new Map<string, StockBalanceEntity[]>();

        if (lotIds.length > 0) {
            const stockRows = await this.stockRepo
                .createQueryBuilder('sb')
                .leftJoinAndSelect('sb.posicion', 'pos')
                .leftJoinAndSelect('pos.depot', 'posDepot')
                .leftJoinAndSelect('sb.deposito', 'depot')
                .where('sb.qtyPrincipal > 0')
                .andWhere('sb.lotId IN (:...lotIds)', { lotIds })
                .getMany();

            for (const row of stockRows) {
                const key = `${row.itemId}::${row.lotId ?? 'SIN_LOTE'}`;
                const arr = balancesByKey.get(key) || [];
                arr.push(row);
                balancesByKey.set(key, arr);
            }
        }

        if (itemIdsNoLot.length > 0) {
            const stockRowsNoLot = await this.stockRepo
                .createQueryBuilder('sb')
                .leftJoinAndSelect('sb.posicion', 'pos')
                .leftJoinAndSelect('pos.depot', 'posDepot')
                .leftJoinAndSelect('sb.deposito', 'depot')
                .where('sb.qtyPrincipal > 0')
                .andWhere('sb.lotId IS NULL')
                .andWhere('sb.itemId IN (:...itemIds)', { itemIds: itemIdsNoLot })
                .getMany();

            for (const row of stockRowsNoLot) {
                const key = `${row.itemId}::SIN_LOTE`;
                const arr = balancesByKey.get(key) || [];
                arr.push(row);
                balancesByKey.set(key, arr);
            }
        }

        const excluidas = await this.excluidaRepo.find({
            where: { documentoId: doc.id },
            relations: ['posicion', 'posicion.depot'],
        });
        const excluidasMap = new Map<string, ImportacionPosicionExcluidaEntity>();
        for (const ex of excluidas) {
            excluidasMap.set(ex.posicionId, ex);
        }

        const { summary, partidas, posiciones } = this.computeRemitoMetrics(
            doc,
            lines,
            balancesByKey,
            excluidasMap,
        );

        return {
            ...summary,
            partidas,
            posiciones,
        };
    }

    async togglePosicionExcluida(
        documentoId: string,
        posicionId: string,
        excluir: boolean,
        userId?: string | null,
        motivo?: string | null,
    ): Promise<RemitoImportacionDetalleDto> {
        const doc = await this.docRepo.findOne({
            where: { id: documentoId, tipo: TipoDocumento.REMITO_ENTRADA },
            relations: ['partner'],
        });
        if (!doc) {
            throw new NotFoundException(`Remito ${documentoId} no encontrado`);
        }
        if (doc.status !== DocumentoStatus.ACTIVO) {
            throw new BadRequestException(`No se pueden modificar exclusiones de un remito en estado "${doc.status}".`);
        }
        if (doc.partner && String((doc.partner as any).origen || '').toUpperCase() !== 'TEMPORAL') {
            throw new BadRequestException('Solo se pueden gestionar exclusiones sobre remitos de proveedores de Importación TEMPORAL.');
        }

        const pos = await this.posRepo.findOne({ where: { id: posicionId } });
        if (!pos) {
            throw new BadRequestException(`Posición ${posicionId} no encontrada`);
        }

        const existing = await this.excluidaRepo.findOne({
            where: { documentoId, posicionId },
        });

        if (excluir) {
            if (!existing) {
                const entity = this.excluidaRepo.create({
                    documentoId,
                    posicionId,
                    userId: userId ?? null,
                    motivo: motivo?.trim() || null,
                });
                await this.excluidaRepo.save(entity);
            } else if (motivo !== undefined) {
                existing.motivo = motivo?.trim() || null;
                await this.excluidaRepo.save(existing);
            }
        } else {
            if (existing) {
                await this.excluidaRepo.remove(existing);
            }
        }

        return this.getRemitoDetalle(documentoId);
    }

    async getProveedores() {
        const partners = await this.partnerRepo
            .createQueryBuilder('p')
            .where('p.isActive = :isActive', { isActive: true })
            .andWhere('(p.type = :supplier OR p.type = :both)', {
                supplier: PartnerType.SUPPLIER,
                both: PartnerType.BOTH,
            })
            .orderBy('p.name', 'ASC')
            .getMany();

        // Contar remitos de entrada activos por proveedor
        const rawCounts = await this.docRepo
            .createQueryBuilder('d')
            .select('d.partnerId', 'partnerId')
            .addSelect('COUNT(d.id)', 'remitosCount')
            .where('d.tipo = :tipo', { tipo: TipoDocumento.REMITO_ENTRADA })
            .andWhere('d.status = :status', { status: DocumentoStatus.ACTIVO })
            .groupBy('d.partnerId')
            .getRawMany();

        const countMap = new Map<string, number>();
        for (const r of rawCounts) {
            if (r.partnerId) countMap.set(r.partnerId, Number(r.remitosCount || 0));
        }

        return partners.map((p) => ({
            id: p.id,
            name: p.name,
            taxId: p.taxId,
            type: p.type,
            origen: p.origen || PartnerOrigen.NACIONAL,
            email: p.email,
            phone: p.phone,
            remitosCount: countMap.get(p.id) || 0,
        }));
    }
}
