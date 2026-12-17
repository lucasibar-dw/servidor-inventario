import { BadRequestException, ConflictException, Injectable, OnModuleInit, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Between, LessThanOrEqual, MoreThanOrEqual, Not, DataSource, In, IsNull } from 'typeorm';
import { v4 as uuidv4 } from 'uuid';
import { PlantEntity } from '../domain/entities/plant.entity';
import { MachineTypeEntity } from '../domain/entities/machine-type.entity';
import { MachineEntity, MachineStatus } from '../domain/entities/machine.entity';
import { MaintenanceLogEntity } from '../domain/entities/maintenance-log.entity';
import { DepotEntity } from 'src/modules/warehouse/infrastructure/persistence/entities/depot.entity';
import { MachineChangeEntity, ChangeType } from '../domain/entities/machine-change.entity';

@Injectable()
export class MaintenanceService implements OnModuleInit {
    private readonly logger = new Logger(MaintenanceService.name);

    constructor(
        @InjectRepository(PlantEntity)
        private readonly plantRepo: Repository<PlantEntity>,
        @InjectRepository(MachineTypeEntity)
        private readonly typeRepo: Repository<MachineTypeEntity>,
        @InjectRepository(MachineEntity)
        private readonly machineRepo: Repository<MachineEntity>,
        @InjectRepository(MaintenanceLogEntity)
        private readonly logRepo: Repository<MaintenanceLogEntity>,
        @InjectRepository(DepotEntity)
        private readonly depotRepo: Repository<DepotEntity>,
        @InjectRepository(MachineChangeEntity)
        private readonly changeRepo: Repository<MachineChangeEntity>,
        private readonly dataSource: DataSource,
    ) { }

    async onModuleInit() {
        await this.syncEnums();
        await this.ensureSchema();
        await this.seed();
        await this.syncDepotPlants();
        await this.syncAllMachines();
    }

    private async ensureSchema() {
        try {
            await this.dataSource.query(`ALTER TABLE IF EXISTS machine_changes ALTER COLUMN "endTime" DROP NOT NULL;`);
            this.logger.log('Verified and ensured machine_changes.endTime is nullable');
        } catch (err: any) {
            this.logger.warn(`Could not alter machine_changes.endTime nullability: ${err?.message}`);
        }
    }

    private async syncEnums() {
        this.logger.log('Checking and syncing MachineStatus enums in database...');
        const statuses = Object.values(MachineStatus);
        
        try {
            // Check for both tables that use the enum
            const tables = ['machines', 'maintenance_logs'];
            const columns = ['status', 'fromStatus', 'toStatus']; // fromStatus/toStatus are in logs

            for (const status of statuses) {
                // Postgres doesn't allow adding enum values inside a transaction in some versions, 
                // but TypeORM usually handles this or we can use raw SQL with IF NOT EXISTS logic
                try {
                    // Try to add the value to the type. Note: ALTER TYPE cannot be run in a transaction block in some PG versions.
                    // We use a try-catch for each to ignore "already exists" errors.
                    await this.dataSource.query(`ALTER TYPE "public"."machines_status_enum" ADD VALUE IF NOT EXISTS '${status}'`);
                } catch (e) {
                    // Ignore if already exists or if type doesn't exist yet
                }
            }
        } catch (error) {
            this.logger.warn('Could not sync enums automatically. This is normal if using a non-Postgres DB or if enums are handled differently.');
        }
    }

    private async syncDepotPlants() {
        this.logger.log('Syncing existing depots with formal plant relations...');
        const dwPlant = await this.plantRepo.findOneBy({ name: 'Der Will' });
        const roPlant = await this.plantRepo.findOneBy({ name: 'Rocotex' });

        if (dwPlant) {
            await this.depotRepo.createQueryBuilder()
                .update()
                .set({ plantId: dwPlant.id } as any)
                .where('planta = :name', { name: 'Der Will' })
                .execute();
        }

        if (roPlant) {
            await this.depotRepo.createQueryBuilder()
                .update()
                .set({ plantId: roPlant.id } as any)
                .where('planta = :name', { name: 'Rocotex' })
                .execute();
        }
    }

    async seed() {
        this.logger.log('Starting Maintenance/Production seeding...');

        // 1. Seed Plants
        const plants = [
            { name: 'Der Will', location: 'Buenos Aires' },
            { name: 'Rocotex', location: 'Catamarca' }
        ];

        for (const p of plants) {
            const exists = await this.plantRepo.findOneBy({ name: p.name });
            if (!exists) {
                await this.plantRepo.save(this.plantRepo.create({ ...p, id: uuidv4() }));
            }
        }

        // 2. Seed Machine Types
        const types = ['Tejeduría', 'Costura', 'Planchas', 'Apiladoras'];
        for (const t of types) {
            const exists = await this.typeRepo.findOneBy({ name: t });
            if (!exists) {
                await this.typeRepo.save(this.typeRepo.create({ name: t, id: uuidv4() }));
            }
        }

        // 3. Seed Machines
        const dwPlant = await this.plantRepo.findOneBy({ name: 'Der Will' });
        const roPlant = await this.plantRepo.findOneBy({ name: 'Rocotex' });
        const tejType = await this.typeRepo.findOneBy({ name: 'Tejeduría' });
        const cosType = await this.typeRepo.findOneBy({ name: 'Costura' });
        const plaType = await this.typeRepo.findOneBy({ name: 'Planchas' });
        const apiType = await this.typeRepo.findOneBy({ name: 'Apiladoras' });

        if (dwPlant && roPlant && tejType && cosType && plaType && apiType) {
            await this.seedMachinesForPlant(dwPlant.id, tejType.id, 190);
            await this.seedMachinesForPlant(dwPlant.id, cosType.id, 20);
            await this.seedMachinesForPlant(dwPlant.id, plaType.id, 4);
            await this.seedMachinesForPlant(dwPlant.id, apiType.id, 4);
            await this.seedMachinesForPlant(roPlant.id, tejType.id, 84);
        }

        this.logger.log('Maintenance/Production seeding completed.');
    }

    private async seedMachinesForPlant(plantId: string, typeId: string, count: number) {
        const existingCount = await this.machineRepo.countBy({ plantId });
        if (existingCount < count) {
            const machines = [];
            for (let i = existingCount + 1; i <= count; i++) {
                machines.push(this.machineRepo.create({
                    id: uuidv4(),
                    plantId,
                    typeId,
                    number: i,
                    codigoInterno: i.toString(),
                    nombre: i.toString(),
                    status: MachineStatus.ACTIVA
                }));
            }
            await this.machineRepo.save(machines);
        }
    }

    async getPlants() {
        return this.plantRepo.find();
    }

    async getMachineTypes(detailed: boolean = false) {
        if (detailed) {
            return this.typeRepo.find({ order: { name: 'ASC' } });
        }
        // Retornar los tipos base (los que no tienen modelo específico o los 4 sectores base)
        const allTypes = await this.typeRepo.find({ order: { name: 'ASC' } });
        const baseTypes = allTypes.filter(t => !t.modelo && !t.marca);
        return baseTypes.length > 0 ? baseTypes : allTypes;
    }

    /**
     * Resuelve un typeId dado a todos los typeIds asociados (si es un tipo base/categoría,
     * incluye tanto el base como todos los subtipos técnicos que comparten esa categoría).
     */
    private async resolveTypeIds(typeId?: string): Promise<string[] | null> {
        if (!typeId || typeId === 'ALL') return null;

        const targetType = await this.typeRepo.findOneBy({ id: typeId });
        if (!targetType) return [typeId];

        // Determinar categoría por category o por name base (ej. 'Tejeduría' o 'TEJEDURIA')
        const category = targetType.category || (
            targetType.name.toLowerCase().includes('tejedur') ? 'TEJEDURIA' :
            targetType.name.toLowerCase().includes('costur') ? 'COSTURA' :
            targetType.name.toLowerCase().includes('plancha') ? 'PLANCHAS' :
            targetType.name.toLowerCase().includes('apilador') ? 'APILADORAS' : null
        );

        if (category) {
            const relatedTypes = await this.typeRepo.find({
                where: { category }
            });
            const ids = new Set<string>(relatedTypes.map(t => t.id));
            ids.add(targetType.id);
            return Array.from(ids);
        }

        return [typeId];
    }

        async getMachines(plantId?: string, typeId?: string) {
        const resolvedTypeIds = await this.resolveTypeIds(typeId);
        const qb = this.machineRepo.createQueryBuilder('m')
            .leftJoinAndSelect('m.plant', 'plant')
            .leftJoinAndSelect('m.type', 'type');

        if (plantId && plantId !== 'ALL' && plantId !== 'undefined') {
            qb.andWhere('m.plantId = :plantId', { plantId });
        }

        if (resolvedTypeIds && resolvedTypeIds.length > 0) {
            qb.andWhere('m.typeId IN (:...typeIds)', { typeIds: resolvedTypeIds });
        }

        const machines = await qb.orderBy('m.number', 'ASC').getMany();

        if (machines.length === 0) return [];

        // Query active changes for these machines (where endTime is NULL)
        const activeChangesQb = this.changeRepo.createQueryBuilder('c')
            .innerJoin('c.machine', 'm')
            .where('c.endTime IS NULL')
            .select(['c.id', 'c.machineId', 'c.changeTypes', 'c.startTime', 'c.observation', 'c.generatedBy']);

        if (plantId && plantId !== 'ALL' && plantId !== 'undefined') {
            activeChangesQb.andWhere('m.plantId = :plantId', { plantId });
        }

        const activeChanges = await activeChangesQb.getMany();

        const activeChangesMap = new Map(activeChanges.map(c => [c.machineId, c]));

        // Fetch logs for all these machines to calculate individual KPIs
        const logs = await this.logRepo.find({
            where: machines.map(m => ({ machineId: m.id })),
            order: { timestamp: 'ASC' }
        });

        const logsByMachine: Record<string, MaintenanceLogEntity[]> = {};
        for (const log of logs) {
            if (!logsByMachine[log.machineId]) logsByMachine[log.machineId] = [];
            logsByMachine[log.machineId].push(log);
        }

        const now = new Date();
        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setDate(now.getDate() - 30);

        return machines.map(machine => {
            const mLogs = logsByMachine[machine.id] || [];
            const kpis = this.calculateKPIs(mLogs, thirtyDaysAgo, now);
            const activeChange = activeChangesMap.get(machine.id);
            
            // Extract numerical values for sorting in frontend
            // mtbfMs and mttrMs are in ms, we can convert to days/hours or just send ms
            return {
                ...machine,
                activeChange: activeChange ? {
                    id: activeChange.id,
                    changeTypes: activeChange.changeTypes,
                    startTime: activeChange.startTime,
                    observation: activeChange.observation,
                    generatedBy: activeChange.generatedBy
                } : null,
                originalStatus: machine.status,
                status: activeChange ? 'CAMBIO' : machine.status,
                mtbf: Math.round(kpis.mtbfMs / (1000 * 60 * 60 * 24) * 10) / 10, // Days
                mttr: Math.round(kpis.mttrMs / (1000 * 60 * 60) * 10) / 10,     // Hours
            };
        });
    }

    async updateMachineStatus(id: string, dto: {
        status: MachineStatus;
        observation?: string;
        generatedBy: string;
        failureType?: string;
        timestamp?: string;
        isBatch?: boolean;
    }) {
        return await this.dataSource.transaction(async (manager) => {
            const machineRepo = manager.getRepository(MachineEntity);
            const logRepo = manager.getRepository(MaintenanceLogEntity);

            const machine = await machineRepo.findOneBy({ id });
            if (!machine) throw new Error('Machine not found');

            const statusChangeDate = dto.timestamp ? new Date(dto.timestamp) : new Date();

            // 1. Si viene desde la carga por Lotes (Histórica/Multiregistro)
            if (dto.isBatch) {
                // Buscamos cuál era el estado real de la máquina justo antes de esta fecha/hora cargada
                const prevLog = await logRepo.findOne({
                    where: {
                        machineId: machine.id,
                        timestamp: LessThanOrEqual(statusChangeDate)
                    },
                    order: { timestamp: 'DESC' }
                });
                const fromStatus = prevLog ? prevLog.toStatus : MachineStatus.ACTIVA;

                // Siempre insertamos el registro histórico en los logs
                const log = logRepo.create({
                    id: uuidv4(),
                    machineId: machine.id,
                    fromStatus,
                    toStatus: dto.status,
                    failureType: dto.failureType,
                    observation: dto.observation,
                    generatedBy: dto.generatedBy,
                    timestamp: statusChangeDate
                });
                await logRepo.save(log);

                // Recalculamos el estado en vivo de la máquina basándonos en el log absolutamente más nuevo.
                // Así, si se insertó un registro de ayer, no le altera el estado físico real de hoy.
                const latestLogOverall = await logRepo.findOne({
                    where: { machineId: machine.id },
                    order: { timestamp: 'DESC' }
                });

                if (latestLogOverall) {
                    machine.status = latestLogOverall.toStatus;
                    machine.lastObservation = latestLogOverall.observation ?? '';
                    machine.lastChangeBy = latestLogOverall.generatedBy;
                    machine.lastFailureType = latestLogOverall.failureType ?? null;
                    machine.lastStatusChange = latestLogOverall.timestamp;
                }
                await machineRepo.save(machine);
                return machine;
            }

            // 2. Comportamiento Estándar (En vivo desde el Dashboard / Tarjetas)
            const fromStatus = machine.status;

            // Si el estado es el mismo, el usuario solo está modificando/enriqueciendo los datos del parte actual
            if (fromStatus === dto.status) {
                const latestLog = await logRepo.findOne({
                    where: { machineId: machine.id },
                    order: { timestamp: 'DESC' }
                });

                if (latestLog) {
                    if (dto.failureType !== undefined) latestLog.failureType = dto.failureType;
                    if (dto.observation !== undefined) latestLog.observation = dto.observation;
                    latestLog.generatedBy = dto.generatedBy;
                    if (dto.timestamp) {
                        latestLog.timestamp = statusChangeDate;
                    }
                    await logRepo.save(latestLog);

                    if (dto.observation !== undefined) machine.lastObservation = dto.observation;
                    machine.lastChangeBy = dto.generatedBy;
                    if (dto.failureType !== undefined) machine.lastFailureType = dto.failureType;
                    if (dto.timestamp) {
                        machine.lastStatusChange = statusChangeDate;
                    }
                    await machineRepo.save(machine);
                    return machine;
                }
            }

            // Si hay un cambio de estado real en vivo, se genera un nuevo registro
            machine.status = dto.status;
            machine.lastObservation = dto.observation ?? '';
            machine.lastChangeBy = dto.generatedBy;
            machine.lastFailureType = dto.failureType ?? null;
            machine.lastStatusChange = statusChangeDate;
            await machineRepo.save(machine);

            const log = logRepo.create({
                id: uuidv4(),
                machineId: machine.id,
                fromStatus,
                toStatus: dto.status,
                failureType: dto.failureType,
                observation: dto.observation,
                generatedBy: dto.generatedBy,
                timestamp: statusChangeDate
            });
            await logRepo.save(log);

            return machine;
        });
    }

    async getMetrics(plantId: string, typeId?: string) {
        const resolvedTypeIds = await this.resolveTypeIds(typeId);

        const totalQb = this.machineRepo.createQueryBuilder('m')
            .where('m.plantId = :plantId', { plantId });
        if (resolvedTypeIds && resolvedTypeIds.length > 0) {
            totalQb.andWhere('m.typeId IN (:...typeIds)', { typeIds: resolvedTypeIds });
        }
        const total = await totalQb.getCount();

        // Query active changes (open machine changes where endTime IS NULL)
        const activeChangesQb = this.changeRepo.createQueryBuilder('c')
            .innerJoin('c.machine', 'm')
            .where('c.endTime IS NULL')
            .andWhere('m.plantId = :plantId', { plantId });

        if (resolvedTypeIds && resolvedTypeIds.length > 0) {
            activeChangesQb.andWhere('m.typeId IN (:...typeIds)', { typeIds: resolvedTypeIds });
        }

        const activeChanges = await activeChangesQb.select(['c.machineId', 'm.status']).getRawMany();
        const activeChangeMachineIds = new Set(activeChanges.map(a => a.c_machineId || a.machineId));
        const activeChangesCount = activeChangeMachineIds.size;
        
        const failuresQuery = this.machineRepo.createQueryBuilder('m')
            .where('m.plantId = :plantId', { plantId })
            .andWhere('m.status != :status', { status: MachineStatus.ACTIVA });

        if (resolvedTypeIds && resolvedTypeIds.length > 0) {
            failuresQuery.andWhere('m.typeId IN (:...typeIds)', { typeIds: resolvedTypeIds });
        }

        const baseFailures = await failuresQuery.getCount();

        const byStatusQuery = this.machineRepo.createQueryBuilder('m')
            .select('m.status', 'status')
            .addSelect('COUNT(*)', 'count')
            .where('m.plantId = :plantId', { plantId });

        if (resolvedTypeIds && resolvedTypeIds.length > 0) {
            byStatusQuery.andWhere('m.typeId IN (:...typeIds)', { typeIds: resolvedTypeIds });
        }

        const rawByStatus = await byStatusQuery
            .groupBy('m.status')
            .getRawMany();

        // Adjust byStatus: machines in active change are deducted from their raw status and added to 'CAMBIO'
        const statusMap: Record<string, number> = {};
        for (const row of rawByStatus) {
            statusMap[row.status] = parseInt(row.count, 10) || 0;
        }

        let activeToCambioDeduction = 0;
        for (const ac of activeChanges) {
            const rawStatus = ac.m_status || ac.status;
            if (rawStatus && statusMap[rawStatus] && statusMap[rawStatus] > 0) {
                statusMap[rawStatus]--;
                if (rawStatus === MachineStatus.ACTIVA) {
                    activeToCambioDeduction++;
                }
            }
        }
        if (activeChangesCount > 0) {
            statusMap['CAMBIO'] = activeChangesCount;
        }

        const byStatus = Object.entries(statusMap)
            .filter(([_, count]) => count > 0)
            .map(([status, count]) => ({ status, count: String(count) }));

        const failures = baseFailures + activeToCambioDeduction;

        return {
            total,
            running: Math.max(0, total - failures),
            failed: failures,
            byStatus
        };
    }

    async getPlantKPIs(plantId: string, startDate?: Date, endDate?: Date, typeId?: string) {
        const resolvedTypeIds = await this.resolveTypeIds(typeId);
        const qb = this.machineRepo.createQueryBuilder('m')
            .where('m.plantId = :plantId', { plantId });
        if (resolvedTypeIds && resolvedTypeIds.length > 0) {
            qb.andWhere('m.typeId IN (:...typeIds)', { typeIds: resolvedTypeIds });
        }
        const machines = await qb.getMany();
        const machineIds = machines.map(m => m.id);
        
        const logs = await this.logRepo.find({
            where: machineIds.length > 0 ? machineIds.map(id => ({ machineId: id })) : [],
            order: { timestamp: 'ASC' }
        });

        let filteredLogs = logs;
        if (startDate && endDate) {
            filteredLogs = logs.filter(l => l.timestamp >= startDate && l.timestamp <= endDate);
        }

        // Group logs by machine
        const logsByMachine: Record<string, MaintenanceLogEntity[]> = {};
        for (const log of filteredLogs) {
            if (!logsByMachine[log.machineId]) logsByMachine[log.machineId] = [];
            logsByMachine[log.machineId].push(log);
        }

        let totalUptimeMs = 0;
        let totalDowntimeMs = 0;
        let totalFailures = 0;
        let totalRepairs = 0;
        let totalTimeToRepairMs = 0;
        let maxPlantUptimeMs = 0;

        for (const machine of machines) {
            const mLogs = logsByMachine[machine.id] || [];
            const machineStartDate = startDate || mLogs[0]?.timestamp || machine.createdAt || new Date();
            const machineEndDate = endDate || new Date();
            
            const mKPIs = this.calculateRawKPIs(mLogs, machineStartDate, machineEndDate);
            
            totalUptimeMs += mKPIs.uptimeMs;
            totalDowntimeMs += mKPIs.downtimeMs;
            totalFailures += mKPIs.failures;
            totalRepairs += mKPIs.repairs;
            totalTimeToRepairMs += mKPIs.totalTimeToRepairMs;
            
            maxPlantUptimeMs += (machineEndDate.getTime() - machineStartDate.getTime());
        }

        const availability = maxPlantUptimeMs > 0 ? (totalUptimeMs / maxPlantUptimeMs) * 100 : 100;
        const mtbfMs = totalFailures > 0 ? totalUptimeMs / totalFailures : totalUptimeMs;
        const mttrMs = totalRepairs > 0 ? totalTimeToRepairMs / totalRepairs : (totalDowntimeMs > 0 ? totalDowntimeMs : 0);

        return {
            availability: availability.toFixed(2) + '%',
            mtbf: this.formatDuration(mtbfMs),
            mttr: this.formatDuration(mttrMs),
            failures: totalFailures,
            repairs: totalRepairs,
            oee: '0%', // Temporalmente en 0% hasta tener carga de producción
        };
    }

    private isActiveStatus(status: MachineStatus): boolean {
        return [
            MachineStatus.ACTIVA,
            MachineStatus.REVISAR,
            MachineStatus.VELOCIDAD_REDUCIDA,
            MachineStatus.FALTA_COSTURA,
            MachineStatus.MUESTRAS
        ].includes(status);
    }

    public calculateRawKPIs(logs: MaintenanceLogEntity[], startDate: Date, endDate: Date) {
        let uptimeMs = 0;
        let downtimeMs = 0;
        let failures = 0;
        let repairs = 0;
        let totalTimeToRepairMs = 0;
        let totalTimeToFailureMs = 0;

        const effectiveStartDate = startDate;
        const effectiveEndDate = endDate;

        let currentStatus = MachineStatus.ACTIVA;
        let lastTime = effectiveStartDate.getTime();
        let currentDowntimeStart: number | null = null;
        let currentUptimeStart: number | null = effectiveStartDate.getTime();

        for (const log of logs) {
            const logTime = log.timestamp.getTime();
            
            if (logTime < effectiveStartDate.getTime()) {
                currentStatus = log.toStatus;
                if (!this.isActiveStatus(currentStatus)) {
                    currentDowntimeStart = effectiveStartDate.getTime();
                    currentUptimeStart = null;
                } else {
                    currentDowntimeStart = null;
                    currentUptimeStart = effectiveStartDate.getTime();
                }
                continue;
            }
            if (logTime > effectiveEndDate.getTime()) break;

            const duration = logTime - lastTime;
            const wasActive = this.isActiveStatus(currentStatus);
            const isNowActive = this.isActiveStatus(log.toStatus);

            if (wasActive) {
                uptimeMs += duration;
                if (!isNowActive) {
                    failures++;
                    if (currentUptimeStart !== null) {
                        totalTimeToFailureMs += (logTime - currentUptimeStart);
                    }
                    currentDowntimeStart = logTime;
                    currentUptimeStart = null;
                }
            } else {
                downtimeMs += duration;
                if (isNowActive) {
                    repairs++;
                    if (currentDowntimeStart !== null) {
                        totalTimeToRepairMs += (logTime - currentDowntimeStart);
                    }
                    currentUptimeStart = logTime;
                    currentDowntimeStart = null;
                }
            }

            currentStatus = log.toStatus;
            lastTime = logTime;
        }

        const finalDuration = effectiveEndDate.getTime() - lastTime;
        if (this.isActiveStatus(currentStatus)) {
            uptimeMs += finalDuration;
            if (currentUptimeStart !== null) {
                totalTimeToFailureMs += (effectiveEndDate.getTime() - currentUptimeStart);
            }
        } else {
            downtimeMs += finalDuration;
            if (currentDowntimeStart !== null) {
                totalTimeToRepairMs += (effectiveEndDate.getTime() - currentDowntimeStart);
            }
        }

        return { uptimeMs, downtimeMs, failures, repairs, totalTimeToRepairMs, totalTimeToFailureMs };
    }

    public calculateKPIs(logs: MaintenanceLogEntity[], startDate: Date, endDate: Date) {
        const raw = this.calculateRawKPIs(logs, startDate, endDate);
        const totalPeriodTime = endDate.getTime() - startDate.getTime();

        const availability = totalPeriodTime > 0 ? (raw.uptimeMs / totalPeriodTime) * 100 : 100;
        const mtbf = raw.failures > 0 ? raw.totalTimeToFailureMs / raw.failures : raw.uptimeMs;
        const mttr = raw.repairs > 0 ? raw.totalTimeToRepairMs / raw.repairs : (raw.downtimeMs > 0 ? raw.downtimeMs : 0);

        return {
            uptime: this.formatDuration(raw.uptimeMs),
            downtime: this.formatDuration(raw.downtimeMs),
            availability: availability.toFixed(2) + '%',
            mtbf: this.formatDuration(mtbf),
            mttr: this.formatDuration(mttr),
            mttf: this.formatDuration(mtbf),
            failures: raw.failures,
            repairs: raw.repairs,
            uptimeMs: raw.uptimeMs,
            downtimeMs: raw.downtimeMs,
            mtbfMs: mtbf,
            mttrMs: mttr,
            oee: '0%', // Temporalmente en 0% hasta tener carga de producción
            history: logs.slice(-10).reverse()
        };
    }

    async findAllLogs(query: { plantId?: string; machineId?: string; startDate?: string; endDate?: string; status?: string; machineNumber?: string; simplified?: boolean }) {
        const qb = this.logRepo.createQueryBuilder('log');

        if (query.simplified) {
            qb.select(['log.id', 'log.timestamp', 'log.fromStatus', 'log.toStatus']);
            if (query.plantId) {
                qb.leftJoin('log.machine', 'machine')
                  .andWhere('machine.plantId = :plantId', { plantId: query.plantId });
            }
        } else {
            qb.leftJoinAndSelect('log.machine', 'machine')
              .leftJoinAndSelect('machine.plant', 'plant');
            if (query.plantId) {
                qb.andWhere('machine.plantId = :plantId', { plantId: query.plantId });
            }
        }

        qb.orderBy('log.timestamp', 'ASC'); // Order by ASC to calculate durations correctly

        if (query.machineId) {
            qb.andWhere('log.machineId = :machineId', { machineId: query.machineId });
        }

        if (query.machineNumber) {
            if (query.simplified && !query.plantId) {
                qb.leftJoin('log.machine', 'machine');
            }
            qb.andWhere('machine.number = :machineNumber', { machineNumber: query.machineNumber });
        }

        if (query.status) {
            qb.andWhere('log.toStatus = :status', { status: query.status });
        }

        if (query.startDate) {
            qb.andWhere('log.timestamp >= :start', { start: new Date(`${query.startDate}T00:00:00.000-03:00`) });
        }

        let endBoundary: Date | null = null;
        if (query.endDate) {
            endBoundary = new Date(`${query.endDate}T23:59:59.999-03:00`);
            qb.andWhere('log.timestamp <= :endBoundary', { endBoundary });
        }

        const logs = await qb.getMany();

        if (query.simplified) {
            return logs;
        }

        // Map each log (except the last one for each machine in the fetched range)
        // to its chronological next log in the same list.
        const nextLogMap = new Map<string, MaintenanceLogEntity>();
        const currentActiveLogPerMachine = new Map<string, MaintenanceLogEntity>();
        const lastLogPerMachine = new Map<string, MaintenanceLogEntity>();

        for (const log of logs) {
            const prevLog = currentActiveLogPerMachine.get(log.machineId);
            if (prevLog) {
                nextLogMap.set(prevLog.id, log);
            }
            currentActiveLogPerMachine.set(log.machineId, log);
            lastLogPerMachine.set(log.machineId, log);
        }

        // For the last log of each machine in the range, check if there is a next log
        // in the database outside our date range.
        const machineIds = Array.from(lastLogPerMachine.keys());
        const nextSubsequentLogMap = new Map<string, MaintenanceLogEntity>();

        if (endBoundary && machineIds.length > 0) {
            const subsequentLogs = await this.logRepo.createQueryBuilder('log')
                .where('log.machineId IN (:...machineIds)', { machineIds })
                .andWhere('log.timestamp > :endBoundary', { endBoundary })
                .orderBy('log.machineId', 'ASC')
                .addOrderBy('log.timestamp', 'ASC')
                .getMany();

            for (const log of subsequentLogs) {
                const lastLog = lastLogPerMachine.get(log.machineId);
                if (lastLog) {
                    if (!nextSubsequentLogMap.has(lastLog.id)) {
                        nextSubsequentLogMap.set(lastLog.id, log);
                    }
                }
            }
        }

        const nowMs = new Date().getTime();
        const enrichedLogs = logs.map((log) => {
            const nextLog = nextLogMap.get(log.id) || nextSubsequentLogMap.get(log.id);
            const durationMs = nextLog 
                ? nextLog.timestamp.getTime() - log.timestamp.getTime() 
                : nowMs - log.timestamp.getTime();

            return {
                ...log,
                durationMs,
                durationFormatted: this.formatDuration(durationMs),
                isResolved: !!nextLog
            };
        });

        return enrichedLogs.reverse(); // Return in DESC order for the UI
    }

    async updateLog(id: string, dto: { observation?: string; failureType?: string; toStatus?: string; generatedBy?: string; timestamp?: string }) {
        const log = await this.logRepo.findOne({ where: { id } });
        if (!log) throw new Error('Log not found');
        
        if (dto.observation !== undefined) log.observation = dto.observation;
        if (dto.failureType !== undefined) log.failureType = dto.failureType;
        if (dto.toStatus !== undefined) log.toStatus = dto.toStatus as MachineStatus;
        if (dto.generatedBy !== undefined) log.generatedBy = dto.generatedBy;
        if (dto.timestamp !== undefined) log.timestamp = new Date(dto.timestamp);
        
        await this.logRepo.save(log);

        // Always sync after an update that could affect chronological order or status
        await this.syncMachineStatus(log.machineId);

        return log;
    }

    async deleteLog(id: string) {
        const log = await this.logRepo.findOneBy({ id });
        if (!log) throw new Error('Log not found');

        const machineId = log.machineId;
        await this.logRepo.remove(log);
        
        // Recalculate status based on the new "latest" log
        await this.syncMachineStatus(machineId);
        
        return log;
    }

    async syncAllMachines() {
        this.logger.log('Synchronizing all machines with their latest logs...');
        const machines = await this.machineRepo.find();
        for (const machine of machines) {
            await this.syncMachineStatus(machine.id);
        }
        this.logger.log('Synchronization completed.');
    }

    private async syncMachineStatus(machineId: string) {
        const machine = await this.machineRepo.findOneBy({ id: machineId });
        if (!machine) return;

        // Find the latest log by timestamp, and then by created order if timestamps are identical
        const latestLog = await this.logRepo.findOne({
            where: { machineId },
            order: { 
                timestamp: 'DESC',
                // Assuming there's a createdAt or we can use the ID if it's sequential (uuid isn't, but we can't do much more without a sequence)
            }
        });

        if (latestLog) {
            machine.status = latestLog.toStatus;
            machine.lastObservation = latestLog.observation ?? '';
            machine.lastChangeBy = latestLog.generatedBy;
            machine.lastFailureType = latestLog.failureType ?? null;
            machine.lastStatusChange = latestLog.timestamp;
        } else {
            // Default to ACTIVA if no logs exist
            machine.status = MachineStatus.ACTIVA;
            machine.lastObservation = '';
            machine.lastChangeBy = '';
            machine.lastFailureType = null;
            machine.lastStatusChange = null;
        }
        await this.machineRepo.save(machine);
    }

    private formatDuration(ms: number): string {
        const seconds = Math.floor(ms / 1000);
        const minutes = Math.floor(seconds / 60);
        const hours = Math.floor(minutes / 60);

        if (hours > 0) return `${hours}h ${minutes % 60}m`;
        if (minutes > 0) return `${minutes}m ${seconds % 60}s`;
        return `${seconds}s`;
    }

    // ===== MACHINE CHANGES (Cambios de Artículos) =====

    async createMachineChange(dto: {
        machineId: string;
        changeTypes: string[];
        startTime: string;
        endTime?: string | null;
        observation?: string;
        generatedBy: string;
    }) {
        const machine = await this.machineRepo.findOneBy({ id: dto.machineId });
        if (!machine) throw new BadRequestException('Máquina no encontrada.');

        const start = new Date(dto.startTime);
        const end = dto.endTime ? new Date(dto.endTime) : null;
        if (isNaN(start.getTime())) throw new BadRequestException('Fecha de inicio inválida.');
        if (end && (isNaN(end.getTime()) || end <= start)) {
            throw new BadRequestException('La fecha de fin del cambio debe ser posterior a la fecha de inicio.');
        }
        if (!end) {
            const active = await this.changeRepo.findOne({ where: { machineId: dto.machineId, endTime: IsNull() } });
            if (active) {
                throw new ConflictException(`La máquina #${machine.number} ya tiene un cambio de artículo abierto en curso. Cerralo antes de abrir uno nuevo.`);
            }
        }

        const change = this.changeRepo.create({
            id: uuidv4(),
            machineId: dto.machineId,
            changeTypes: dto.changeTypes,
            startTime: start,
            endTime: end,
            observation: dto.observation || null,
            generatedBy: dto.generatedBy,
        });
        await this.changeRepo.save(change);

        return this.changeRepo.findOne({
            where: { id: change.id },
            relations: ['machine'],
        });
    }

    async createMachineChangesBulk(items: Array<{
        machineId: string;
        changeTypes: string[];
        startTime: string;
        endTime?: string | null;
        observation?: string;
        generatedBy: string;
    }>) {
        if (!items || items.length === 0) throw new BadRequestException('No se enviaron cambios.');

        // Validate all machines exist upfront
        const machineIds = [...new Set(items.map(i => i.machineId))];
        const machines = await this.machineRepo.findByIds(machineIds);
        if (machines.length !== machineIds.length) {
            const found = new Set(machines.map(m => m.id));
            const missing = machineIds.filter(id => !found.has(id));
            throw new BadRequestException(`Máquinas no encontradas: ${missing.join(', ')}`);
        }

        const machineById = new Map(machines.map(m => [m.id, m]));
        const openInBatch = new Set<string>();
        for (const dto of items) {
            const start = new Date(dto.startTime);
            const end = dto.endTime ? new Date(dto.endTime) : null;
            if (isNaN(start.getTime())) throw new BadRequestException('Fecha de inicio inválida.');
            if (end && (isNaN(end.getTime()) || end <= start)) {
                throw new BadRequestException(`La fecha de fin debe ser posterior al inicio (máquina #${machineById.get(dto.machineId)?.number ?? dto.machineId}).`);
            }
            if (!end) {
                if (openInBatch.has(dto.machineId)) {
                    throw new ConflictException(`La máquina #${machineById.get(dto.machineId)?.number} aparece duplicada con más de un cambio abierto en el mismo envío.`);
                }
                openInBatch.add(dto.machineId);
                const active = await this.changeRepo.findOne({ where: { machineId: dto.machineId, endTime: IsNull() } });
                if (active) {
                    throw new ConflictException(`La máquina #${machineById.get(dto.machineId)?.number} ya tiene un cambio abierto en curso.`);
                }
            }
        }

        // Save all in a single transaction
        const savedIds: string[] = [];
        await this.dataSource.transaction(async (manager) => {
            const changeRepo = manager.getRepository(MachineChangeEntity);
            for (const dto of items) {
                const change = changeRepo.create({
                    id: uuidv4(),
                    machineId: dto.machineId,
                    changeTypes: dto.changeTypes,
                    startTime: new Date(dto.startTime),
                    endTime: dto.endTime ? new Date(dto.endTime) : null,
                    observation: dto.observation || null,
                    generatedBy: dto.generatedBy,
                });
                await changeRepo.save(change);
                savedIds.push(change.id);
            }
        });

        return this.changeRepo.find({
            where: savedIds.map(id => ({ id })),
            relations: ['machine'],
        });
    }

    async getMachineChanges(query: {
        plantId?: string;
        startDate?: string;
        endDate?: string;
        machineNumber?: string;
        changeType?: string;
        generatedBy?: string;
        search?: string;
    }) {
        const qb = this.changeRepo.createQueryBuilder('change')
            .leftJoinAndSelect('change.machine', 'machine')
            .leftJoinAndSelect('machine.plant', 'plant')
            .orderBy('change.startTime', 'DESC');

        if (query.plantId) {
            qb.andWhere('machine.plantId = :plantId', { plantId: query.plantId });
        }

        if (query.machineNumber) {
            qb.andWhere('machine.number = :machineNumber', { machineNumber: query.machineNumber });
        }

        if (query.startDate) {
            qb.andWhere('change.startTime >= :start', { start: new Date(`${query.startDate}T00:00:00.000-03:00`) });
        }

        if (query.endDate) {
            qb.andWhere('change.startTime <= :end', { end: new Date(`${query.endDate}T23:59:59.999-03:00`) });
        }

        if (query.changeType) {
            qb.andWhere('change.changeTypes ::jsonb @> :changeType', { changeType: JSON.stringify([query.changeType]) });
        }

        if (query.generatedBy) {
            qb.andWhere('change.generatedBy ILIKE :generatedBy', { generatedBy: `%${query.generatedBy}%` });
        }

        if (query.search) {
            const trimmedSearch = query.search.trim();
            const isNumericSearch = /^\d+$/.test(trimmedSearch);
            if (isNumericSearch) {
                qb.andWhere(
                    '(change.observation ILIKE :search OR change.generatedBy ILIKE :search OR machine.number = :searchNum)',
                    { search: `%${trimmedSearch}%`, searchNum: parseInt(trimmedSearch, 10) }
                );
            } else {
                qb.andWhere(
                    '(change.observation ILIKE :search OR change.generatedBy ILIKE :search)',
                    { search: `%${trimmedSearch}%` }
                );
            }
        }

        const changes = await qb.getMany();

        return changes.map(c => {
            const isOngoing = !c.endTime;
            const durationMs = isOngoing
                ? Date.now() - new Date(c.startTime).getTime()
                : new Date(c.endTime!).getTime() - new Date(c.startTime).getTime();

            return {
                ...c,
                durationMs: isOngoing ? null : durationMs,
                durationFormatted: isOngoing ? 'En curso' : this.formatDuration(durationMs),
                isOngoing,
            };
        });
    }

    async updateMachineChange(id: string, dto: {
        machineId?: string;
        changeTypes?: string[];
        startTime?: string;
        endTime?: string | null;
        observation?: string;
        generatedBy?: string;
    }) {
        const change = await this.changeRepo.findOne({ where: { id } });
        if (!change) throw new BadRequestException('Cambio de máquina no encontrado.');

        const oldMachineId = change.machineId;
        if (dto.machineId !== undefined) {
            const machine = await this.machineRepo.findOneBy({ id: dto.machineId });
            if (!machine) throw new BadRequestException('Máquina no encontrada.');
            change.machineId = dto.machineId;
        }
        if (dto.changeTypes !== undefined) change.changeTypes = dto.changeTypes;
        if (dto.startTime !== undefined) change.startTime = new Date(dto.startTime);
        if (dto.endTime !== undefined) {
            change.endTime = dto.endTime ? new Date(dto.endTime) : null;
        }
        if (change.endTime && change.endTime <= change.startTime) {
            throw new BadRequestException('La fecha de fin del cambio debe ser posterior a la fecha de inicio.');
        }
        if (dto.observation !== undefined) change.observation = dto.observation;
        if (dto.generatedBy !== undefined) change.generatedBy = dto.generatedBy;

        await this.changeRepo.save(change);

        // Resincronizar máquina actual y anterior (si cambió de máquina)
        await this.syncMachineStatus(change.machineId);
        if (oldMachineId !== change.machineId) {
            await this.syncMachineStatus(oldMachineId);
        }

        return this.changeRepo.findOne({
            where: { id },
            relations: ['machine', 'machine.plant'],
        });
    }

    async deleteMachineChange(id: string) {
        const change = await this.changeRepo.findOneBy({ id });
        if (!change) throw new Error('Machine change not found');
        await this.changeRepo.remove(change);
        return { message: 'Cambio eliminado correctamente' };
    }

    // ===== DISPONIBILIDAD HISTÓRICA =====

    private computeMedian(values: number[]): number {
        if (!values || values.length === 0) return 0;
        const sorted = [...values].sort((a, b) => a - b);
        const half = Math.floor(sorted.length / 2);
        if (sorted.length % 2 !== 0) return sorted[half];
        return Math.round((sorted[half - 1] + sorted[half]) / 2);
    }

    private mergeIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
        if (intervals.length <= 1) return intervals;
        const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
        const merged: Array<[number, number]> = [sorted[0]];
        for (let i = 1; i < sorted.length; i++) {
            const prev = merged[merged.length - 1];
            const curr = sorted[i];
            if (curr[0] <= prev[1]) {
                prev[1] = Math.max(prev[1], curr[1]);
            } else {
                merged.push([curr[0], curr[1]]);
            }
        }
        return merged;
    }

    private sumIntervals(intervals: Array<[number, number]>): number {
        let total = 0;
        for (const [s, e] of intervals) {
            if (e > s) total += e - s;
        }
        return total;
    }

    private sumIntervalsInWindow(intervals: Array<[number, number]>, winStart: number, winEnd: number): number {
        let total = 0;
        for (const [s, e] of intervals) {
            const a = Math.max(s, winStart);
            const b = Math.min(e, winEnd);
            if (b > a) total += b - a;
        }
        return total;
    }

    private getArgentinaDateString(date: Date): string {
        const argTime = new Date(date.getTime() - 3 * 60 * 60 * 1000);
        return argTime.toISOString().slice(0, 10);
    }

    async getDisponibilidadHistorica(query: {
        startDate?: string;
        endDate?: string;
        plantId?: string;
        typeId?: string;
        machineId?: string;
    }) {
        const now = new Date();
        const defaultEndStr = this.getArgentinaDateString(now);
        const sevenDaysAgo = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000);
        const defaultStartStr = this.getArgentinaDateString(sevenDaysAgo);

        const startDateStr = query.startDate || defaultStartStr;
        const endDateStr = query.endDate || defaultEndStr;

        const periodStart = new Date(`${startDateStr}T00:00:00.000-03:00`);
        const rawPeriodEnd = new Date(`${endDateStr}T23:59:59.999-03:00`);
        const periodEnd = rawPeriodEnd > now ? now : rawPeriodEnd;

        const startMs = periodStart.getTime();
        const endMs = periodEnd.getTime();

        if (isNaN(startMs) || isNaN(endMs) || endMs <= startMs) {
            return {
                period: {
                    startDate: startDateStr,
                    endDate: endDateStr,
                    effectiveStart: periodStart.toISOString(),
                    effectiveEnd: periodEnd.toISOString(),
                    calendarMsPerMachine: 0,
                },
                summary: {
                    totalMachines: 0,
                    availabilityPct: 0,
                    calendarMs: 0,
                    expectedChangesMs: 0,
                    expectedUptimeMs: 0,
                    actualChangesMs: 0,
                    changeDeviationMs: 0,
                    downtimeFailuresMs: 0,
                    overlapMs: 0,
                    totalDowntimeMs: 0,
                    actualUptimeMs: 0,
                    totalChanges: 0,
                    totalFailures: 0,
                },
                changeMedians: [],
                dailySeries: [],
                machines: [],
            };
        }

        // 1. Obtener máquinas filtradas
        const resolvedTypeIds = await this.resolveTypeIds(query.typeId);
        const mQb = this.machineRepo.createQueryBuilder('m')
            .leftJoinAndSelect('m.plant', 'plant')
            .leftJoinAndSelect('m.type', 'type')
            .orderBy('m.number', 'ASC');

        if (query.plantId && query.plantId !== 'ALL') {
            mQb.andWhere('m.plantId = :plantId', { plantId: query.plantId });
        }
        if (resolvedTypeIds && resolvedTypeIds.length > 0) {
            mQb.andWhere('m.typeId IN (:...typeIds)', { typeIds: resolvedTypeIds });
        }
        if (query.machineId && query.machineId !== 'ALL') {
            mQb.andWhere('m.id = :machineId', { machineId: query.machineId });
        }

        const machines = await mQb.getMany();
        const calendarMsPerMachine = endMs - startMs;

        if (machines.length === 0) {
            return {
                period: {
                    startDate: startDateStr,
                    endDate: endDateStr,
                    effectiveStart: periodStart.toISOString(),
                    effectiveEnd: periodEnd.toISOString(),
                    calendarMsPerMachine,
                },
                summary: {
                    totalMachines: 0,
                    availabilityPct: 0,
                    calendarMs: 0,
                    expectedChangesMs: 0,
                    expectedUptimeMs: 0,
                    actualChangesMs: 0,
                    changeDeviationMs: 0,
                    downtimeFailuresMs: 0,
                    overlapMs: 0,
                    totalDowntimeMs: 0,
                    actualUptimeMs: 0,
                    totalChanges: 0,
                    totalFailures: 0,
                },
                changeMedians: [],
                dailySeries: [],
                machines: [],
            };
        }

        const machineIds = machines.map(m => m.id);

        // 2. Calcular medianas históricas globales por combinación de changeTypes (solo columnas livianas)
        const finishedChangesRaw = await this.changeRepo.createQueryBuilder('c')
            .select('c.changeTypes', 'changeTypes')
            .addSelect('c.startTime', 'startTime')
            .addSelect('c.endTime', 'endTime')
            .where('c.endTime IS NOT NULL')
            .andWhere('c.endTime > c.startTime')
            .getRawMany();

        const durationsByCombo = new Map<string, { combination: string[]; durations: number[] }>();
        const allFinishedDurations: number[] = [];

        for (const row of finishedChangesRaw) {
            const s = new Date(row.startTime).getTime();
            const e = new Date(row.endTime).getTime();
            const dur = e - s;
            if (!isFinite(dur) || dur <= 0) continue;

            const typesArr: string[] = Array.isArray(row.changeTypes)
                ? [...row.changeTypes].map(String).sort()
                : [];
            const key = typesArr.length > 0 ? typesArr.join('+') : 'OTRO';

            if (!durationsByCombo.has(key)) {
                durationsByCombo.set(key, { combination: typesArr, durations: [] });
            }
            durationsByCombo.get(key)!.durations.push(dur);
            allFinishedDurations.push(dur);
        }

        const globalMedianMs = this.computeMedian(allFinishedDurations);
        const medianByKey = new Map<string, number>();
        const changeMedians: Array<{
            key: string;
            combination: string[];
            medianMs: number;
            sampleCount: number;
        }> = [];

        for (const [key, entry] of durationsByCombo.entries()) {
            const med = this.computeMedian(entry.durations);
            medianByKey.set(key, med);
            changeMedians.push({
                key,
                combination: entry.combination,
                medianMs: med,
                sampleCount: entry.durations.length,
            });
        }
        changeMedians.sort((a, b) => b.sampleCount - a.sampleCount);

        // 3. Estado inicial de cada máquina justo antes de periodStart (1 query optimizada)
        const prevLogsRaw: Array<{ machineId: string; toStatus: MachineStatus }> = await this.dataSource.query(
            `SELECT DISTINCT ON ("machineId") "machineId", "toStatus"
             FROM maintenance_logs
             WHERE "machineId" = ANY($1) AND "timestamp" < $2
             ORDER BY "machineId", "timestamp" DESC`,
            [machineIds, periodStart]
        );
        const initialStatusByMachine = new Map<string, MachineStatus>();
        for (const row of prevLogsRaw) {
            initialStatusByMachine.set(row.machineId, row.toStatus);
        }

        // 4. Logs dentro del período
        const periodLogs = await this.logRepo.createQueryBuilder('l')
            .select(['l.id', 'l.machineId', 'l.toStatus', 'l.timestamp', 'l.failureType'])
            .where('l.machineId IN (:...machineIds)', { machineIds })
            .andWhere('l.timestamp >= :start AND l.timestamp <= :end', { start: periodStart, end: periodEnd })
            .orderBy('l.timestamp', 'ASC')
            .getMany();

        const logsByMachine = new Map<string, MaintenanceLogEntity[]>();
        for (const log of periodLogs) {
            if (!logsByMachine.has(log.machineId)) logsByMachine.set(log.machineId, []);
            logsByMachine.get(log.machineId)!.push(log);
        }

        // 5. Cambios que intersectan el período
        const periodChanges = await this.changeRepo.createQueryBuilder('c')
            .select(['c.id', 'c.machineId', 'c.changeTypes', 'c.startTime', 'c.endTime', 'c.generatedBy', 'c.observation'])
            .where('c.machineId IN (:...machineIds)', { machineIds })
            .andWhere('c.startTime <= :end', { end: periodEnd })
            .andWhere('(c.endTime IS NULL OR c.endTime >= :start)', { start: periodStart })
            .orderBy('c.startTime', 'ASC')
            .getMany();

        const changesByMachine = new Map<string, MachineChangeEntity[]>();
        for (const ch of periodChanges) {
            if (!changesByMachine.has(ch.machineId)) changesByMachine.set(ch.machineId, []);
            changesByMachine.get(ch.machineId)!.push(ch);
        }

        // 6. Construir intervalos y métricas por máquina
        const machineIntervals: Array<{
            mergedFailures: Array<[number, number]>;
            mergedChanges: Array<[number, number]>;
            mergedTotal: Array<[number, number]>;
            changeExpectedEvents: Array<{ startMs: number; expectedMs: number }>;
        }> = [];

        let sumCalendarMs = 0;
        let sumExpectedChangesMs = 0;
        let sumExpectedUptimeMs = 0;
        let sumActualChangesMs = 0;
        let sumDowntimeFailuresMs = 0;
        let sumOverlapMs = 0;
        let sumTotalDowntimeMs = 0;
        let sumActualUptimeMs = 0;
        let sumTotalChanges = 0;
        let sumTotalFailures = 0;

        const machinesResult = machines.map((m) => {
            const mLogs = logsByMachine.get(m.id) || [];
            const mChanges = changesByMachine.get(m.id) || [];

            // 6a. Intervalos de falla desde maintenance_logs
            const failureIntervals: Array<[number, number]> = [];
            let currentStatus = initialStatusByMachine.get(m.id) ?? MachineStatus.ACTIVA;
            let cursor = startMs;
            let failureCount = !this.isActiveStatus(currentStatus) ? 1 : 0;

            for (const log of mLogs) {
                const t = log.timestamp.getTime();
                if (t < startMs || t > endMs) continue;

                const wasActive = this.isActiveStatus(currentStatus);
                const nowActive = this.isActiveStatus(log.toStatus);

                if (!wasActive && t > cursor) {
                    failureIntervals.push([cursor, t]);
                }
                if (wasActive && !nowActive) {
                    failureCount++;
                }

                currentStatus = log.toStatus;
                cursor = t;
            }
            if (!this.isActiveStatus(currentStatus) && endMs > cursor) {
                failureIntervals.push([cursor, endMs]);
            }

            // 6b. Intervalos y desvíos de cambios desde machine_changes
            const changeIntervals: Array<[number, number]> = [];
            const changeExpectedEvents: Array<{ startMs: number; expectedMs: number }> = [];
            let rawExpectedChangesMs = 0;

            const changeDetails = mChanges.map((ch) => {
                const rawStart = ch.startTime.getTime();
                const rawEnd = ch.endTime ? ch.endTime.getTime() : endMs;
                const clampedStart = Math.max(rawStart, startMs);
                const clampedEnd = Math.min(rawEnd, endMs);
                const actualMs = Math.max(0, clampedEnd - clampedStart);

                if (clampedEnd > clampedStart) {
                    changeIntervals.push([clampedStart, clampedEnd]);
                }

                const typesArr = Array.isArray(ch.changeTypes)
                    ? [...ch.changeTypes].map(String).sort()
                    : [];
                const key = typesArr.length > 0 ? typesArr.join('+') : 'OTRO';
                const expectedMs = medianByKey.get(key) ?? globalMedianMs;

                rawExpectedChangesMs += expectedMs;
                changeExpectedEvents.push({ startMs: clampedStart, expectedMs });

                return {
                    id: ch.id,
                    changeTypes: typesArr,
                    combinationKey: key,
                    startTime: ch.startTime.toISOString(),
                    endTime: ch.endTime ? ch.endTime.toISOString() : null,
                    isOngoing: !ch.endTime,
                    expectedMs,
                    actualMs,
                    deviationMs: actualMs - expectedMs,
                    generatedBy: ch.generatedBy,
                    observation: ch.observation || null,
                };
            });

            const mergedFailures = this.mergeIntervals(failureIntervals);
            const mergedChanges = this.mergeIntervals(changeIntervals);
            const mergedTotal = this.mergeIntervals([...mergedFailures, ...mergedChanges]);

            const downtimeFailuresMs = this.sumIntervals(mergedFailures);
            const actualChangesMs = this.sumIntervals(mergedChanges);
            const totalDowntimeMs = this.sumIntervals(mergedTotal);
            const overlapMs = Math.max(0, downtimeFailuresMs + actualChangesMs - totalDowntimeMs);

            const expectedChangesMs = Math.min(calendarMsPerMachine, rawExpectedChangesMs);
            const expectedUptimeMs = Math.max(0, calendarMsPerMachine - expectedChangesMs);
            const actualUptimeMs = Math.max(0, calendarMsPerMachine - totalDowntimeMs);
            const changeDeviationMs = actualChangesMs - expectedChangesMs;

            const availabilityPct = expectedUptimeMs > 0
                ? Math.min(100, Math.round((actualUptimeMs / expectedUptimeMs) * 1000) / 10)
                : (actualUptimeMs > 0 ? 100 : 0);

            sumCalendarMs += calendarMsPerMachine;
            sumExpectedChangesMs += expectedChangesMs;
            sumExpectedUptimeMs += expectedUptimeMs;
            sumActualChangesMs += actualChangesMs;
            sumDowntimeFailuresMs += downtimeFailuresMs;
            sumOverlapMs += overlapMs;
            sumTotalDowntimeMs += totalDowntimeMs;
            sumActualUptimeMs += actualUptimeMs;
            sumTotalChanges += mChanges.length;
            sumTotalFailures += failureCount;

            machineIntervals.push({
                mergedFailures,
                mergedChanges,
                mergedTotal,
                changeExpectedEvents,
            });

            return {
                machineId: m.id,
                number: m.number,
                nombre: m.nombre,
                codigoInterno: m.codigoInterno,
                currentStatus: m.status,
                plantName: m.plant?.name || '',
                typeName: m.type?.name || '',
                availabilityPct,
                calendarMs: calendarMsPerMachine,
                expectedChangesMs,
                expectedUptimeMs,
                actualChangesMs,
                changeDeviationMs,
                downtimeFailuresMs,
                overlapMs,
                totalDowntimeMs,
                actualUptimeMs,
                changeCount: mChanges.length,
                failureCount,
                changes: changeDetails,
            };
        });

        const generalAvailabilityPct = sumExpectedUptimeMs > 0
            ? Math.min(100, Math.round((sumActualUptimeMs / sumExpectedUptimeMs) * 1000) / 10)
            : (sumActualUptimeMs > 0 ? 100 : 0);

        // 7. Serie diaria (hasta 90 días para mantener respuesta ágil)
        const dailySeries: Array<{
            date: string;
            availabilityPct: number;
            expectedUptimeHours: number;
            actualUptimeHours: number;
            failuresHours: number;
            actualChangesHours: number;
            expectedChangesHours: number;
            changeDeviationMinutes: number;
        }> = [];

        const dayMs = 24 * 60 * 60 * 1000;
        const totalDaysApprox = Math.ceil((endMs - startMs) / dayMs);
        if (totalDaysApprox <= 90) {
            let dayCursor = new Date(`${startDateStr}T00:00:00.000-03:00`).getTime();
            while (dayCursor < endMs) {
                const winStart = Math.max(dayCursor, startMs);
                const winEnd = Math.min(dayCursor + dayMs, endMs);
                const winDur = Math.max(0, winEnd - winStart);

                if (winDur > 0) {
                    let dExpectedChanges = 0;
                    let dExpectedUptime = 0;
                    let dActualChanges = 0;
                    let dFailures = 0;
                    let dActualUptime = 0;

                    for (const mi of machineIntervals) {
                        const mFail = this.sumIntervalsInWindow(mi.mergedFailures, winStart, winEnd);
                        const mChg = this.sumIntervalsInWindow(mi.mergedChanges, winStart, winEnd);
                        const mTot = this.sumIntervalsInWindow(mi.mergedTotal, winStart, winEnd);
                        let mExpChg = 0;
                        for (const ev of mi.changeExpectedEvents) {
                            if (ev.startMs >= winStart && ev.startMs < winEnd) {
                                mExpChg += ev.expectedMs;
                            }
                        }
                        mExpChg = Math.min(winDur, mExpChg);

                        dExpectedChanges += mExpChg;
                        dExpectedUptime += Math.max(0, winDur - mExpChg);
                        dActualChanges += mChg;
                        dFailures += mFail;
                        dActualUptime += Math.max(0, winDur - mTot);
                    }

                    const dAvail = dExpectedUptime > 0
                        ? Math.min(100, Math.round((dActualUptime / dExpectedUptime) * 1000) / 10)
                        : (dActualUptime > 0 ? 100 : 0);

                    const toHours = (ms: number) => Math.round((ms / 3600000) * 100) / 100;
                    dailySeries.push({
                        date: this.getArgentinaDateString(new Date(dayCursor + 12 * 60 * 60 * 1000)),
                        availabilityPct: dAvail,
                        expectedUptimeHours: toHours(dExpectedUptime),
                        actualUptimeHours: toHours(dActualUptime),
                        failuresHours: toHours(dFailures),
                        actualChangesHours: toHours(dActualChanges),
                        expectedChangesHours: toHours(dExpectedChanges),
                        changeDeviationMinutes: Math.round((dActualChanges - dExpectedChanges) / 60000),
                    });
                }

                dayCursor += dayMs;
            }
        }

        return {
            period: {
                startDate: startDateStr,
                endDate: endDateStr,
                effectiveStart: periodStart.toISOString(),
                effectiveEnd: periodEnd.toISOString(),
                calendarMsPerMachine,
            },
            summary: {
                totalMachines: machines.length,
                availabilityPct: generalAvailabilityPct,
                calendarMs: sumCalendarMs,
                expectedChangesMs: sumExpectedChangesMs,
                expectedUptimeMs: sumExpectedUptimeMs,
                actualChangesMs: sumActualChangesMs,
                changeDeviationMs: sumActualChangesMs - sumExpectedChangesMs,
                downtimeFailuresMs: sumDowntimeFailuresMs,
                overlapMs: sumOverlapMs,
                totalDowntimeMs: sumTotalDowntimeMs,
                actualUptimeMs: sumActualUptimeMs,
                totalChanges: sumTotalChanges,
                totalFailures: sumTotalFailures,
            },
            changeMedians,
            dailySeries,
            machines: machinesResult,
        };
    }
}
