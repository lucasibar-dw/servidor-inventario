import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import {
    BatchEntity,
    BatchInspectionStatus,
    BatchQualityCheckItem,
    BatchQualityStatus,
} from '../../../warehouse/infrastructure/persistence/entities/batch.entity';
import { StockBalanceEntity } from '../../../warehouse/infrastructure/persistence/entities/stock-balance.entity';
import { SystemConfigService } from '../../../config/application/services/system-config.service';
import { QualityTestTemplateEntity } from '../../infrastructure/persistence/entities/quality-test-template.entity';
import { ItemCategoryEntity } from '../../../config/infrastructure/persistence/entities/item-category.entity';

const NO_SUPPLIER_KEY = '__SIN_PROVEEDOR__';

@Injectable()
export class QualityLotsService implements OnModuleInit {
    private readonly logger = new Logger(QualityLotsService.name);

    constructor(
        @InjectRepository(BatchEntity)
        private readonly batchRepo: Repository<BatchEntity>,
        @InjectRepository(StockBalanceEntity)
        private readonly stockRepo: Repository<StockBalanceEntity>,
        @InjectRepository(QualityTestTemplateEntity)
        private readonly templateRepo: Repository<QualityTestTemplateEntity>,
        @InjectRepository(ItemCategoryEntity)
        private readonly categoryRepo: Repository<ItemCategoryEntity>,
        private readonly systemConfigService: SystemConfigService,
        private readonly dataSource: DataSource,
    ) {}

    async onModuleInit() {
        try {
            await this.dataSource.query(`
                ALTER TABLE batches
                ADD COLUMN IF NOT EXISTS "inspectionStatus" VARCHAR(30) NOT NULL DEFAULT 'SIN_TESTEAR';

                ALTER TABLE batches
                ADD COLUMN IF NOT EXISTS "qualityChecks" JSONB DEFAULT NULL;

                ALTER TABLE batches
                ADD COLUMN IF NOT EXISTS "consumptionOrder" INT DEFAULT NULL;

                CREATE TABLE IF NOT EXISTS quality_test_templates (
                    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                    "categoryId" UUID NOT NULL REFERENCES item_categories(id) ON DELETE CASCADE,
                    nombre VARCHAR(150) NOT NULL,
                    descripcion TEXT NULL,
                    orden INT NOT NULL DEFAULT 0,
                    activo BOOLEAN NOT NULL DEFAULT true,
                    "createdAt" TIMESTAMP NOT NULL DEFAULT NOW()
                );

                CREATE INDEX IF NOT EXISTS "IDX_quality_test_templates_category"
                ON quality_test_templates ("categoryId", activo);
            `);

            // Limpiar lotes viejos marcados automáticamente como "Ingreso directo / Adición rápida"
            await this.dataSource.query(`
                UPDATE batches
                SET "qualityTestedAt" = NULL,
                    "qualityTestedBy" = NULL,
                    "inspectionStatus" = 'SIN_TESTEAR'
                WHERE "qualityTestedBy" IN (
                    'Ingreso directo (Cuarentena inactiva)',
                    'Adición rápida (Cuarentena inactiva)'
                )
                  AND "inspectionStatus" = 'SIN_TESTEAR';
            `);

            // Lotes que sí tuvieron liberación manual real en el pasado pasan a APROBADO
            await this.dataSource.query(`
                UPDATE batches
                SET "inspectionStatus" = 'APROBADO'
                WHERE "inspectionStatus" = 'SIN_TESTEAR'
                  AND "qualityStatus" = 'RELEASED'
                  AND "qualityTestedAt" IS NOT NULL
                  AND COALESCE("qualityNotes", '') <> 'Aprobación masiva de cuarentena';
            `);

            this.logger.log('Quality inspection schema and templates table ensured.');
        } catch (error: any) {
            this.logger.warn(`Could not ensure quality inspection schema: ${error?.message}`);
        }
    }

    private getUserDepotScope(user?: any): { isAdmin: boolean; allowedDepotIds: string[] } {
        const isAdmin = user?.role?.toUpperCase() === 'ADMIN';
        const allowedDepotIds: string[] = user?.allowedDepotIds ?? [];
        return { isAdmin, allowedDepotIds };
    }

    async findAll(filters: {
        page?: number;
        pageSize?: number;
        status?: BatchQualityStatus;
        inspectionStatus?: BatchInspectionStatus;
        q?: string;
        depositoId?: string;
        categoryId?: string;
        supplierId?: string;
        itemId?: string;
    }, user?: any) {
        const page = Math.max(1, Number(filters.page) || 1);
        const pageSize = Math.min(200, Math.max(10, Number(filters.pageSize) || 25));
        const { isAdmin, allowedDepotIds } = this.getUserDepotScope(user);

        const emptyInspectionSummary = {
            sinTestear: 0,
            enProceso: 0,
            aprobado: 0,
            observado: 0,
            rechazado: 0,
            ignorado: 0,
            total: 0,
        };

        if (!isAdmin && allowedDepotIds.length === 0) {
            return {
                data: [],
                total: 0,
                page,
                pageSize,
                totalPages: 1,
                summary: { quarantine: 0, released: 0, rejected: 0, total: 0 },
                inspectionSummary: emptyInspectionSummary,
            };
        }

        const applyBaseFilters = (qb: ReturnType<Repository<BatchEntity>['createQueryBuilder']>) => {
            qb.where('EXISTS (SELECT 1 FROM stock_balance stock WHERE stock."lotId" = batch.id AND stock."qtyPrincipal" > 0)');

            if (!isAdmin) {
                qb.andWhere(
                    'EXISTS (SELECT 1 FROM stock_balance allowed_stock WHERE allowed_stock."lotId" = batch.id AND allowed_stock."depositoId" IN (:...allowedDepotIds) AND allowed_stock."qtyPrincipal" > 0)',
                    { allowedDepotIds },
                );
            }
            if (filters.depositoId) {
                qb.andWhere(
                    'EXISTS (SELECT 1 FROM stock_balance depot_stock WHERE depot_stock."lotId" = batch.id AND depot_stock."depositoId" = :depositoId AND depot_stock."qtyPrincipal" > 0)',
                    { depositoId: filters.depositoId },
                );
            }
            if (filters.categoryId) {
                qb.andWhere('item.categoryId = :categoryId', { categoryId: filters.categoryId });
            }
            if (filters.supplierId) {
                if (filters.supplierId === NO_SUPPLIER_KEY) {
                    qb.andWhere('COALESCE(batch.supplierId, item.supplierId) IS NULL');
                } else {
                    qb.andWhere('COALESCE(batch.supplierId, item.supplierId) = :supplierId', { supplierId: filters.supplierId });
                }
            }
            if (filters.itemId) {
                qb.andWhere('batch.itemId = :itemId', { itemId: filters.itemId });
            }
            if (filters.q?.trim()) {
                qb.andWhere(
                    '(batch.lotNumber ILIKE :q OR item.codigoInterno ILIKE :q OR item.descripcion ILIKE :q OR supplier.name ILIKE :q OR itemSupplier.name ILIKE :q)',
                    { q: `%${filters.q.trim()}%` },
                );
            }
            return qb;
        };

        const query = this.batchRepo.createQueryBuilder('batch')
            .leftJoinAndSelect('batch.item', 'item')
            .leftJoinAndSelect('item.category', 'category')
            .leftJoinAndSelect('category.depot', 'categoryDepot')
            .leftJoinAndSelect('item.supplier', 'itemSupplier')
            .leftJoinAndSelect('batch.supplier', 'supplier')
            .orderBy('batch.createdAt', 'DESC')
            .addOrderBy('batch.lotNumber', 'DESC');

        applyBaseFilters(query);

        if (filters.status) {
            query.andWhere('batch.qualityStatus = :status', { status: filters.status });
        }
        if (filters.inspectionStatus) {
            query.andWhere('batch.inspectionStatus = :inspectionStatus', { inspectionStatus: filters.inspectionStatus });
        }

        const [batches, total] = await query.skip((page - 1) * pageSize).take(pageSize).getManyAndCount();
        const ids = batches.map((batch) => batch.id);
        const balances = ids.length
            ? await this.stockRepo.createQueryBuilder('stock')
                .leftJoinAndSelect('stock.posicion', 'position')
                .leftJoinAndSelect('position.depot', 'depot')
                .where('stock.lotId IN (:...ids)', { ids })
                .andWhere('stock.qtyPrincipal > 0')
                .getMany()
            : [];
        const byBatch = new Map<string, StockBalanceEntity[]>();
        balances.forEach((balance) => byBatch.set(balance.lotId!, [...(byBatch.get(balance.lotId!) ?? []), balance]));

        // Summary por qualityStatus
        const scopeQuality = this.batchRepo.createQueryBuilder('batch')
            .leftJoin('batch.item', 'item')
            .leftJoin('item.supplier', 'itemSupplier')
            .leftJoin('batch.supplier', 'supplier')
            .select('batch.qualityStatus', 'status')
            .addSelect('COUNT(*)', 'count')
            .groupBy('batch.qualityStatus');
        applyBaseFilters(scopeQuality);
        const counts = await scopeQuality.getRawMany<{ status: BatchQualityStatus; count: string }>();
        const countMap = new Map(counts.map((row) => [row.status, Number(row.count)]));

        // Summary por inspectionStatus
        const scopeInspection = this.batchRepo.createQueryBuilder('batch')
            .leftJoin('batch.item', 'item')
            .leftJoin('item.supplier', 'itemSupplier')
            .leftJoin('batch.supplier', 'supplier')
            .select('batch.inspectionStatus', 'status')
            .addSelect('COUNT(*)', 'count')
            .groupBy('batch.inspectionStatus');
        applyBaseFilters(scopeInspection);
        const inspCounts = await scopeInspection.getRawMany<{ status: BatchInspectionStatus; count: string }>();
        const inspMap = new Map(inspCounts.map((row) => [row.status, Number(row.count)]));

        return {
            data: batches.map((batch) => {
                const stock = byBatch.get(batch.id) ?? [];
                const effectiveSupplier = batch.supplier ?? batch.item?.supplier ?? null;
                return {
                    ...batch,
                    supplier: effectiveSupplier ? { id: effectiveSupplier.id, name: effectiveSupplier.name } : null,
                    item: batch.item
                        ? {
                            id: batch.item.id,
                            codigoInterno: batch.item.codigoInterno,
                            descripcion: batch.item.descripcion,
                            unidadPrincipal: batch.item.unidadPrincipal,
                            categoryId: batch.item.categoryId,
                            category: batch.item.category
                                ? {
                                    id: batch.item.category.id,
                                    nombre: batch.item.category.nombre,
                                    depositoId: batch.item.category.depositoId,
                                    depositoNombre: batch.item.category.depot?.nombre ?? null,
                                }
                                : null,
                        }
                        : null,
                    totalQtyPrincipal: stock.reduce((sum, balance) => sum + Number(balance.qtyPrincipal), 0),
                    locations: stock.map((balance) => ({
                        depositoId: balance.depositoId,
                        deposito: balance.posicion?.depot?.nombre ?? null,
                        posicion: balance.posicion?.codigo ?? null,
                        qtyPrincipal: Number(balance.qtyPrincipal),
                    })),
                };
            }),
            total,
            page,
            pageSize,
            totalPages: Math.max(1, Math.ceil(total / pageSize)),
            summary: {
                quarantine: countMap.get(BatchQualityStatus.QUARANTINE) ?? 0,
                released: countMap.get(BatchQualityStatus.RELEASED) ?? 0,
                rejected: countMap.get(BatchQualityStatus.REJECTED) ?? 0,
                total: [...countMap.values()].reduce((sum, count) => sum + count, 0),
            },
            inspectionSummary: {
                sinTestear: inspMap.get(BatchInspectionStatus.SIN_TESTEAR) ?? 0,
                enProceso: inspMap.get(BatchInspectionStatus.EN_PROCESO) ?? 0,
                aprobado: inspMap.get(BatchInspectionStatus.APROBADO) ?? 0,
                observado: inspMap.get(BatchInspectionStatus.OBSERVADO) ?? 0,
                rechazado: inspMap.get(BatchInspectionStatus.RECHAZADO) ?? 0,
                ignorado: inspMap.get(BatchInspectionStatus.IGNORADO) ?? 0,
                total: [...inspMap.values()].reduce((sum, count) => sum + count, 0),
            },
        };
    }

    async getLocalizedFilters(
        params: { categoryId?: string; supplierId?: string; depositoId?: string },
        user?: any,
    ) {
        const { isAdmin, allowedDepotIds } = this.getUserDepotScope(user);
        if (!isAdmin && allowedDepotIds.length === 0) {
            return { categories: [], suppliers: [], items: [] };
        }

        const buildStockCondition = (alias: string) => {
            const conditions = [`EXISTS (SELECT 1 FROM stock_balance sb WHERE sb."lotId" = ${alias}.id AND sb."qtyPrincipal" > 0)`];
            if (!isAdmin) {
                conditions.push(
                    `EXISTS (SELECT 1 FROM stock_balance sb_allow WHERE sb_allow."lotId" = ${alias}.id AND sb_allow."depositoId" IN (:...allowedDepotIds) AND sb_allow."qtyPrincipal" > 0)`,
                );
            }
            if (params.depositoId) {
                conditions.push(
                    `EXISTS (SELECT 1 FROM stock_balance sb_dep WHERE sb_dep."lotId" = ${alias}.id AND sb_dep."depositoId" = :depositoId AND sb_dep."qtyPrincipal" > 0)`,
                );
            }
            return conditions.join(' AND ');
        };

        const queryParams: Record<string, any> = {};
        if (!isAdmin) queryParams.allowedDepotIds = allowedDepotIds;
        if (params.depositoId) queryParams.depositoId = params.depositoId;

        // 1. Categorías con stock activo
        const catRows = await this.batchRepo.createQueryBuilder('b')
            .innerJoin('b.item', 'i')
            .innerJoin('i.category', 'c')
            .leftJoin('c.depot', 'd')
            .select('c.id', 'id')
            .addSelect('c.nombre', 'nombre')
            .addSelect('c.depositoId', 'depositoId')
            .addSelect('d.nombre', 'depositoNombre')
            .addSelect('COUNT(DISTINCT b.id)', 'lotsCount')
            .addSelect(`COUNT(DISTINCT CASE WHEN b."inspectionStatus" = 'SIN_TESTEAR' THEN b.id END)`, 'untestedCount')
            .where(buildStockCondition('b'), queryParams)
            .groupBy('c.id')
            .addGroupBy('c.nombre')
            .addGroupBy('c.depositoId')
            .addGroupBy('d.nombre')
            .orderBy('d.nombre', 'ASC')
            .addOrderBy('c.nombre', 'ASC')
            .getRawMany();

        // 2. Proveedores con stock activo (filtrados por categoría si está seleccionada)
        const supQb = this.batchRepo.createQueryBuilder('b')
            .innerJoin('b.item', 'i')
            .leftJoin('partners', 'p', 'p.id = COALESCE(b."supplierId", i."supplierId")')
            .select(`COALESCE(CAST(p.id AS TEXT), '${NO_SUPPLIER_KEY}')`, 'id')
            .addSelect(`COALESCE(p.name, 'Sin proveedor asignado')`, 'name')
            .addSelect('COUNT(DISTINCT b.id)', 'lotsCount')
            .addSelect(`COUNT(DISTINCT CASE WHEN b."inspectionStatus" = 'SIN_TESTEAR' THEN b.id END)`, 'untestedCount')
            .where(buildStockCondition('b'), queryParams)
            .groupBy('p.id')
            .addGroupBy('p.name')
            .orderBy('p.name', 'ASC');

        if (params.categoryId) {
            supQb.andWhere('i.categoryId = :categoryId', { categoryId: params.categoryId });
        }
        const supRows = await supQb.getRawMany();

        // 3. Ítems con stock activo (filtrados por categoría y proveedor si están seleccionados)
        const itemQb = this.batchRepo.createQueryBuilder('b')
            .innerJoin('b.item', 'i')
            .select('i.id', 'id')
            .addSelect('i.codigoInterno', 'codigoInterno')
            .addSelect('i.descripcion', 'descripcion')
            .addSelect('i.unidadPrincipal', 'unidadPrincipal')
            .addSelect('COUNT(DISTINCT b.id)', 'lotsCount')
            .addSelect(`COUNT(DISTINCT CASE WHEN b."inspectionStatus" = 'SIN_TESTEAR' THEN b.id END)`, 'untestedCount')
            .where(buildStockCondition('b'), queryParams)
            .groupBy('i.id')
            .addGroupBy('i.codigoInterno')
            .addGroupBy('i.descripcion')
            .addGroupBy('i.unidadPrincipal')
            .orderBy('i.descripcion', 'ASC');

        if (params.categoryId) {
            itemQb.andWhere('i.categoryId = :categoryId', { categoryId: params.categoryId });
        }
        if (params.supplierId) {
            if (params.supplierId === NO_SUPPLIER_KEY) {
                itemQb.andWhere('COALESCE(b."supplierId", i."supplierId") IS NULL');
            } else {
                itemQb.andWhere('COALESCE(b."supplierId", i."supplierId") = :supplierId', { supplierId: params.supplierId });
            }
        }
        const itemRows = await itemQb.getRawMany();

        return {
            categories: catRows.map((r) => ({
                id: r.id,
                nombre: r.nombre,
                depositoId: r.depositoId,
                depositoNombre: r.depositoNombre ?? null,
                lotsCount: Number(r.lotsCount),
                untestedCount: Number(r.untestedCount),
            })),
            suppliers: supRows.map((r) => ({
                id: r.id,
                name: r.name,
                lotsCount: Number(r.lotsCount),
                untestedCount: Number(r.untestedCount),
            })),
            items: itemRows.map((r) => ({
                id: r.id,
                codigoInterno: r.codigoInterno,
                descripcion: r.descripcion,
                unidadPrincipal: r.unidadPrincipal,
                lotsCount: Number(r.lotsCount),
                untestedCount: Number(r.untestedCount),
            })),
        };
    }

    private async assertUserCanAccessBatch(batchId: string, user?: any): Promise<void> {
        if (!user) return;
        const { isAdmin, allowedDepotIds } = this.getUserDepotScope(user);
        if (isAdmin) return;
        const balances = await this.stockRepo.find({
            where: { lotId: batchId },
            select: ['depositoId'],
        });
        if (balances.length === 0) return;
        const hasAccess = balances.some((b) => allowedDepotIds.includes(b.depositoId));
        if (!hasAccess) {
            throw new ForbiddenException('No tenés acceso al depósito donde se encuentra este lote.');
        }
    }

    private isSupervisorOrAdmin(user?: any): boolean {
        if (!user?.role) return false;
        return ['ADMIN', 'SUPERVISOR'].includes(String(user.role).toUpperCase());
    }

    async inspect(
        id: string,
        userLabel: string,
        payload: {
            inspectionStatus: BatchInspectionStatus;
            checks?: BatchQualityCheckItem[];
            notes?: string | null;
            blockStock?: boolean;
        },
        user?: any,
    ) {
        const batch = await this.batchRepo.findOne({ where: { id }, relations: ['item', 'supplier'] });
        if (!batch) throw new NotFoundException('Lote no encontrado.');

        await this.assertUserCanAccessBatch(id, user);

        if (!Object.values(BatchInspectionStatus).includes(payload.inspectionStatus)) {
            throw new BadRequestException('Estado de inspección inválido.');
        }

        const prevQualityStatus = batch.qualityStatus;
        const effectiveNotes = payload.notes !== undefined
            ? (payload.notes?.trim() || null)
            : (batch.qualityNotes?.trim() || null);

        // Exigir motivo al rechazar o retener en cuarentena
        if (
            payload.inspectionStatus === BatchInspectionStatus.RECHAZADO ||
            (payload.inspectionStatus === BatchInspectionStatus.OBSERVADO && payload.blockStock)
        ) {
            if (!effectiveNotes) {
                throw new BadRequestException('Debés ingresar un motivo en Observaciones al rechazar o bloquear un lote en cuarentena.');
            }
        }

        // Revertir un lote RECHAZADO a APROBADO requiere rol Supervisor/Admin y justificación obligatoria
        if (prevQualityStatus === BatchQualityStatus.REJECTED && payload.inspectionStatus === BatchInspectionStatus.APROBADO) {
            if (user && !this.isSupervisorOrAdmin(user)) {
                throw new ForbiddenException('Solo un SUPERVISOR o ADMIN puede revertir y liberar un lote previamente RECHAZADO.');
            }
            if (!effectiveNotes) {
                throw new BadRequestException('Debés indicar una justificación obligatoria en Observaciones para liberar un lote RECHAZADO.');
            }
        }

        const nowIso = new Date().toISOString();
        const prevMap = new Map<string, BatchQualityCheckItem>(
            (batch.qualityChecks ?? []).map((c) => [c.templateId, c]),
        );

        if (Array.isArray(payload.checks)) {
            batch.qualityChecks = payload.checks.map((check) => {
                const prev = prevMap.get(check.templateId);
                const changed = !prev || prev.status !== check.status || (prev.notes ?? '') !== (check.notes ?? '');
                return {
                    templateId: check.templateId,
                    name: check.name,
                    status: check.status,
                    notes: check.notes?.trim() || null,
                    checkedAt: check.status === 'PENDIENTE' ? null : (changed ? nowIso : (prev?.checkedAt ?? nowIso)),
                    checkedBy: check.status === 'PENDIENTE' ? null : (changed ? userLabel : (prev?.checkedBy ?? userLabel)),
                };
            });
        }

        // Si se aprueba con alguna prueba en FALLO, exigir justificación explícita
        if (payload.inspectionStatus === BatchInspectionStatus.APROBADO) {
            const hasFailedCheck = (batch.qualityChecks ?? []).some((c) => c.status === 'FALLO');
            if (hasFailedCheck && !effectiveNotes) {
                throw new BadRequestException(
                    'El lote tiene pruebas individuales marcadas con FALLO. Debés ingresar una justificación en Observaciones para aprobarlo por excepción.'
                );
            }
        }

        batch.inspectionStatus = payload.inspectionStatus;
        if (payload.notes !== undefined) {
            batch.qualityNotes = payload.notes?.trim() || null;
        }

        if (payload.inspectionStatus === BatchInspectionStatus.SIN_TESTEAR) {
            batch.qualityTestedAt = null;
            batch.qualityTestedBy = null;
            // NUNCA liberar automáticamente un lote que estaba RECHAZADO
        } else {
            batch.qualityTestedAt = new Date();
            batch.qualityTestedBy = userLabel;

            switch (payload.inspectionStatus) {
                case BatchInspectionStatus.APROBADO:
                    batch.qualityStatus = BatchQualityStatus.RELEASED;
                    break;
                case BatchInspectionStatus.RECHAZADO:
                    batch.qualityStatus = BatchQualityStatus.REJECTED;
                    break;
                case BatchInspectionStatus.OBSERVADO:
                    if (payload.blockStock) {
                        batch.qualityStatus = BatchQualityStatus.QUARANTINE;
                    } else if (prevQualityStatus !== BatchQualityStatus.REJECTED) {
                        batch.qualityStatus = BatchQualityStatus.RELEASED;
                    }
                    break;
                case BatchInspectionStatus.IGNORADO:
                case BatchInspectionStatus.EN_PROCESO:
                    // NUNCA liberar automáticamente un lote RECHAZADO ni en QUARANTINE
                    break;
            }
        }

        const saved = await this.batchRepo.save(batch);

        // Si pasó de RELEASED a REJECTED o QUARANTINE, chequear si ya hubo salidas previas de este lote
        let priorOutflowsWarning: { count: number; totalKg: number } | null = null;
        if (
            prevQualityStatus === BatchQualityStatus.RELEASED &&
            (saved.qualityStatus === BatchQualityStatus.REJECTED || saved.qualityStatus === BatchQualityStatus.QUARANTINE)
        ) {
            const rows = await this.dataSource.query(
                `SELECT COUNT(*)::int AS cnt, COALESCE(SUM("qtyPrincipal"), 0)::numeric AS total_kg
                 FROM movimientos
                 WHERE "lotId" = $1
                   AND status = 'ACTIVO'
                   AND tipo IN ('REMITO_SALIDA', 'ENTREGA_PRODUCCION')`,
                [id],
            );
            const cnt = Number(rows?.[0]?.cnt || 0);
            const totalKg = Number(rows?.[0]?.total_kg || 0);
            if (cnt > 0) {
                priorOutflowsWarning = { count: cnt, totalKg };
            }
        }

        return { ...saved, priorOutflowsWarning };
    }

    async release(id: string, userLabel: string, notes?: string | null, user?: any) {
        const batch = await this.batchRepo.findOne({ where: { id }, relations: ['item', 'supplier'] });
        if (!batch) throw new NotFoundException('Lote no encontrado.');
        await this.assertUserCanAccessBatch(id, user);

        if (batch.qualityStatus === BatchQualityStatus.RELEASED) {
            throw new BadRequestException('El lote ya está liberado.');
        }
        if (batch.qualityStatus === BatchQualityStatus.REJECTED) {
            if (user && !this.isSupervisorOrAdmin(user)) {
                throw new ForbiddenException('Solo un SUPERVISOR o ADMIN puede liberar un lote que fue RECHAZADO.');
            }
            if (!notes?.trim()) {
                throw new BadRequestException('Debés ingresar una justificación obligatoria para liberar un lote RECHAZADO.');
            }
        }
        batch.qualityStatus = BatchQualityStatus.RELEASED;
        batch.inspectionStatus = BatchInspectionStatus.APROBADO;
        batch.qualityTestedAt = new Date();
        batch.qualityTestedBy = userLabel;
        batch.qualityNotes = notes?.trim() || null;
        return this.batchRepo.save(batch);
    }

    async getConfig() {
        const quarantineEnabled = await this.systemConfigService.isQuarantineEnabled();
        return { quarantineEnabled };
    }

    async setConfig(enabled: boolean) {
        const quarantineEnabled = await this.systemConfigService.setQuarantineEnabled(enabled);
        return { quarantineEnabled };
    }

    async releaseAll(userLabel: string, user?: any) {
        const { isAdmin, allowedDepotIds } = this.getUserDepotScope(user);

        // Excluir lotes retenidos intencionalmente como OBSERVADO y respetar depósitos permitidos del usuario
        const qb = this.batchRepo.createQueryBuilder('b')
            .select('b.id', 'id')
            .where('b.qualityStatus = :status', { status: BatchQualityStatus.QUARANTINE })
            .andWhere('b.inspectionStatus <> :observado', { observado: BatchInspectionStatus.OBSERVADO });

        if (!isAdmin) {
            if (allowedDepotIds.length === 0) {
                return { releasedCount: 0 };
            }
            qb.andWhere(
                `EXISTS (
                    SELECT 1 FROM stock_balance sb
                    WHERE sb."lotId" = b.id AND sb."depositoId" IN (:...allowedDepotIds)
                )`,
                { allowedDepotIds },
            );
        }

        const rows = await qb.getRawMany();
        const ids = rows.map((r) => r.id);
        if (ids.length === 0) {
            return { releasedCount: 0 };
        }

        const result = await this.batchRepo.createQueryBuilder()
            .update(BatchEntity)
            .set({
                qualityStatus: BatchQualityStatus.RELEASED,
                inspectionStatus: BatchInspectionStatus.APROBADO,
                qualityTestedAt: new Date(),
                qualityTestedBy: userLabel,
                qualityNotes: 'Aprobación masiva de cuarentena',
            })
            .whereInIds(ids)
            .execute();

        return { releasedCount: result.affected || 0 };
    }

    // ─── Plantillas de pruebas intermedias por categoría ─────────────────────────

    async getTemplates(categoryId?: string) {
        const qb = this.templateRepo.createQueryBuilder('tpl')
            .leftJoinAndSelect('tpl.category', 'category')
            .leftJoinAndSelect('category.depot', 'depot')
            .where('tpl.activo = true')
            .orderBy('tpl.orden', 'ASC')
            .addOrderBy('tpl.createdAt', 'ASC');

        if (categoryId) {
            qb.andWhere('tpl.categoryId = :categoryId', { categoryId });
        }

        const rows = await qb.getMany();
        return rows.map((row) => ({
            id: row.id,
            categoryId: row.categoryId,
            categoryNombre: row.category?.nombre ?? null,
            depositoNombre: row.category?.depot?.nombre ?? null,
            nombre: row.nombre,
            descripcion: row.descripcion,
            orden: row.orden,
            activo: row.activo,
        }));
    }

    async createTemplate(dto: { categoryId: string; nombre: string; descripcion?: string | null; orden?: number }) {
        if (!dto.categoryId) throw new BadRequestException('La categoría es obligatoria.');
        const nombre = dto.nombre?.trim();
        if (!nombre) throw new BadRequestException('El nombre de la prueba es obligatorio.');

        const category = await this.categoryRepo.findOne({ where: { id: dto.categoryId } });
        if (!category) throw new NotFoundException('Categoría no encontrada.');

        const count = await this.templateRepo.count({ where: { categoryId: dto.categoryId, activo: true } });

        const tpl = this.templateRepo.create({
            categoryId: dto.categoryId,
            nombre,
            descripcion: dto.descripcion?.trim() || null,
            orden: dto.orden ?? count,
            activo: true,
        });
        return this.templateRepo.save(tpl);
    }

    async updateTemplate(id: string, dto: { nombre?: string; descripcion?: string | null; orden?: number; activo?: boolean }) {
        const tpl = await this.templateRepo.findOne({ where: { id } });
        if (!tpl) throw new NotFoundException('Prueba no encontrada.');

        if (dto.nombre !== undefined) {
            const nombre = dto.nombre.trim();
            if (!nombre) throw new BadRequestException('El nombre de la prueba no puede estar vacío.');
            tpl.nombre = nombre;
        }
        if (dto.descripcion !== undefined) {
            tpl.descripcion = dto.descripcion?.trim() || null;
        }
        if (dto.orden !== undefined) {
            tpl.orden = Number(dto.orden);
        }
        if (dto.activo !== undefined) {
            tpl.activo = Boolean(dto.activo);
        }
        return this.templateRepo.save(tpl);
    }

    async deleteTemplate(id: string) {
        const tpl = await this.templateRepo.findOne({ where: { id } });
        if (!tpl) throw new NotFoundException('Prueba no encontrada.');
        tpl.activo = false;
        await this.templateRepo.save(tpl);
        return { deleted: true, id };
    }

    private extractContainerNumber(numero?: string | null): string | null {
        const cleaned = (numero || '').trim();
        const match = cleaned.match(/(\d{4}[A-Za-z])$/);
        return match ? match[1].toUpperCase() : null;
    }

    async getCottonContainers(
        filters: { color?: 'ALL' | 'BLANCO' | 'NEGRO'; q?: string; depositoId?: string },
        user?: any,
    ) {
        const { isAdmin, allowedDepotIds } = this.getUserDepotScope(user);
        if (!isAdmin && allowedDepotIds.length === 0) {
            return [];
        }

        const params: any[] = [];
        let whereExtra = '';

        if (filters.depositoId) {
            params.push(filters.depositoId);
            whereExtra += ` AND sb."depositoId" = $${params.length}`;
        } else if (!isAdmin && allowedDepotIds.length > 0) {
            params.push(allowedDepotIds);
            whereExtra += ` AND sb."depositoId" = ANY($${params.length}::uuid[])`;
        }

        const rawRows: any[] = await this.dataSource.query(
            `
            SELECT DISTINCT ON (sb.id, d.id)
                sb.id AS "stockBalanceId",
                sb."depositoId",
                dep.nombre AS "depotName",
                sb."posicionId",
                pos.codigo AS "positionCode",
                pos.categoria AS "positionCategory",
                sb."qtyPrincipal",
                sb."qtySecundaria",
                b.id AS "batchId",
                b."lotNumber",
                b."consumptionOrder",
                b."qualityStatus",
                b."inspectionStatus",
                b.observaciones AS "batchObservaciones",
                b."createdAt" AS "batchCreatedAt",
                i.id AS "itemId",
                i."codigoInterno",
                i.descripcion AS "itemDescription",
                i."unidadPrincipal",
                i."unidadSecundaria",
                i.tono AS "itemTono",
                ic.nombre AS "categoryName",
                d.id AS "documentoId",
                d.numero AS "remitoNumero",
                TO_CHAR(d.fecha, 'YYYY-MM-DD') AS "remitoFecha",
                p.id AS "supplierId",
                p.name AS "supplierName"
            FROM public.stock_balance sb
            INNER JOIN public.batches b ON b.id = sb."lotId"
            INNER JOIN public.items i ON i.id = sb."itemId"
            LEFT JOIN public.item_categories ic ON ic.id = i."categoryId"
            INNER JOIN public.positions pos ON pos.id = sb."posicionId"
            INNER JOIN public.depots dep ON dep.id = sb."depositoId"
            INNER JOIN public.movimientos m
                ON m."lotId" = b.id
                AND m."itemId" = sb."itemId"
                AND m.tipo = 'REMITO_ENTRADA'
                AND m.status = 'ACTIVO'
            INNER JOIN public.documentos d
                ON d.id = m."documentoId"
                AND d.tipo = 'REMITO_ENTRADA'
                AND d.status = 'ACTIVO'
            INNER JOIN public.partners p
                ON p.id = d."partnerId"
                AND p.origen = 'TEMPORAL'
            WHERE sb."qtyPrincipal" > 0
              AND (
                UPPER(COALESCE(ic.nombre, '')) IN ('ALGODON-BLANCO', 'ALGODON-NEGRO')
                OR (
                    UPPER(COALESCE(ic.nombre, '')) = 'ALGODON'
                    AND (
                        i.descripcion ILIKE '%blanco%'
                        OR i.descripcion ILIKE '%negro%'
                        OR i.tono IN ('BLANCO', 'NEGRO')
                    )
                )
              )
              ${whereExtra}
            ORDER BY sb.id, d.id, d.fecha ASC
            `,
            params,
        );

        const containersMap = new Map<string, any>();

        for (const row of rawRows) {
            const catUpper = String(row.categoryName || '').toUpperCase();
            const descLower = String(row.itemDescription || '').toLowerCase();
            const tonoUpper = String(row.itemTono || '').toUpperCase();

            let color: 'BLANCO' | 'NEGRO' | null = null;
            if (catUpper === 'ALGODON-BLANCO' || tonoUpper === 'BLANCO' || descLower.includes('blanco')) {
                color = 'BLANCO';
            } else if (catUpper === 'ALGODON-NEGRO' || tonoUpper === 'NEGRO' || descLower.includes('negro')) {
                color = 'NEGRO';
            }
            if (!color) continue;
            if (filters.color && filters.color !== 'ALL' && color !== filters.color) continue;

            const containerNumber = this.extractContainerNumber(row.remitoNumero);
            if (!containerNumber) continue;

            const containerKey = `${row.documentoId}::${color}`;
            let container = containersMap.get(containerKey);
            if (!container) {
                container = {
                    key: containerKey,
                    documentoId: row.documentoId,
                    containerNumber,
                    remitoNumero: row.remitoNumero,
                    remitoFecha: row.remitoFecha,
                    supplierId: row.supplierId,
                    supplierName: row.supplierName,
                    color,
                    totalKilos: 0,
                    totalUnits: 0,
                    batchesMap: new Map<string, any>(),
                };
                containersMap.set(containerKey, container);
            }

            const kilos = Number(row.qtyPrincipal || 0);
            const units = Number(row.qtySecundaria || 0);
            container.totalKilos += kilos;
            container.totalUnits += units;

            let batchEntry = container.batchesMap.get(row.batchId);
            if (!batchEntry) {
                batchEntry = {
                    batchId: row.batchId,
                    lotNumber: row.lotNumber,
                    itemId: row.itemId,
                    itemCode: row.codigoInterno,
                    itemDescription: row.itemDescription,
                    unidadPrincipal: row.unidadPrincipal || 'kg',
                    unidadSecundaria: row.unidadSecundaria || 'un',
                    consumptionOrder: row.consumptionOrder !== null && row.consumptionOrder !== undefined ? Number(row.consumptionOrder) : null,
                    qualityStatus: row.qualityStatus,
                    inspectionStatus: row.inspectionStatus,
                    observaciones: row.batchObservaciones || null,
                    totalKilos: 0,
                    totalUnits: 0,
                    positions: [],
                };
                container.batchesMap.set(row.batchId, batchEntry);
            }

            batchEntry.totalKilos += kilos;
            batchEntry.totalUnits += units;
            batchEntry.positions.push({
                positionId: row.posicionId,
                positionCode: row.positionCode,
                positionCategory: row.positionCategory,
                depotId: row.depositoId,
                depotName: row.depotName,
                kilos,
                units,
            });
        }

        const qNorm = (filters.q || '').trim().toLowerCase();

        const containers = Array.from(containersMap.values())
            .map((c) => {
                const batches = Array.from(c.batchesMap.values()).sort((a: any, b: any) => {
                    const ordA = a.consumptionOrder ?? Number.MAX_SAFE_INTEGER;
                    const ordB = b.consumptionOrder ?? Number.MAX_SAFE_INTEGER;
                    if (ordA !== ordB) return ordA - ordB;
                    return String(a.lotNumber || '').localeCompare(String(b.lotNumber || ''), undefined, { numeric: true });
                });
                const { batchesMap, ...rest } = c;
                return {
                    ...rest,
                    totalKilos: Math.round(rest.totalKilos * 1000) / 1000,
                    totalUnits: Math.round(rest.totalUnits * 1000) / 1000,
                    batchesCount: batches.length,
                    batches,
                };
            })
            .filter((c) => {
                if (!qNorm) return true;
                const haystack = [
                    c.containerNumber,
                    c.remitoNumero,
                    c.supplierName,
                    c.color,
                    ...c.batches.flatMap((b: any) => [
                        b.lotNumber,
                        b.itemCode,
                        b.itemDescription,
                        ...b.positions.map((p: any) => p.positionCode),
                    ]),
                ]
                    .filter(Boolean)
                    .join(' ')
                    .toLowerCase();
                return qNorm.split(/\s+/).every((token) => haystack.includes(token));
            })
            .sort((a, b) => {
                if (a.remitoFecha !== b.remitoFecha) return String(a.remitoFecha).localeCompare(String(b.remitoFecha));
                return String(a.containerNumber).localeCompare(String(b.containerNumber), undefined, { numeric: true });
            });

        // Asignar posición FIFO por color (1° Contenedor Blanco, 2° Contenedor Blanco, etc.)
        const fifoCounter: Record<string, number> = { BLANCO: 0, NEGRO: 0 };
        return containers.map((c) => {
            fifoCounter[c.color] = (fifoCounter[c.color] || 0) + 1;
            return {
                ...c,
                fifoRank: fifoCounter[c.color],
            };
        });
    }

    async updateConsumptionOrder(items: Array<{ batchId: string; consumptionOrder: number | null }>) {
        if (!Array.isArray(items) || items.length === 0) {
            throw new BadRequestException('Debe enviar al menos una partida para ordenar.');
        }

        await this.dataSource.transaction(async (manager) => {
            for (const item of items) {
                if (!item.batchId) continue;
                const orderVal = item.consumptionOrder === null || item.consumptionOrder === undefined
                    ? null
                    : Number(item.consumptionOrder);
                await manager.update(BatchEntity, { id: item.batchId }, { consumptionOrder: orderVal });
            }
        });

        return { updated: items.length };
    }
}
