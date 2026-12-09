import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post, Query, Request, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../../../infrastructure/auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../../../infrastructure/auth/guards/roles.guard';
import { Roles } from '../../../../infrastructure/auth/decorators/roles.decorator';
import { Sectors } from '../../../../infrastructure/auth/decorators/sectors.decorator';
import {
    BatchInspectionStatus,
    BatchQualityCheckItem,
    BatchQualityStatus,
} from '../../../warehouse/infrastructure/persistence/entities/batch.entity';
import { QualityLotsService } from '../../application/services/quality-lots.service';

@Controller('quality/lots')
@UseGuards(JwtAuthGuard, RolesGuard)
@Sectors('CALIDAD', 'DEPOSITO')
export class QualityLotsController {
    constructor(private readonly service: QualityLotsService) {}

    @Get('config')
    getConfig() {
        return this.service.getConfig();
    }

    @Patch('config')
    @Roles('ADMIN', 'SUPERVISOR')
    @Sectors('CALIDAD')
    setConfig(@Body() body: { enabled: boolean }) {
        if (typeof body?.enabled !== 'boolean') {
            throw new BadRequestException('El campo "enabled" debe ser booleano.');
        }
        return this.service.setConfig(body.enabled);
    }

    @Post('release-all')
    @Roles('ADMIN', 'SUPERVISOR')
    @Sectors('CALIDAD')
    releaseAll(@Request() request: any) {
        return this.service.releaseAll(request.user?.username ?? request.user?.id ?? 'Usuario', request.user);
    }

    @Get('localized/filters')
    getLocalizedFilters(
        @Request() request: any,
        @Query('categoryId') categoryId?: string,
        @Query('supplierId') supplierId?: string,
        @Query('depositoId') depositoId?: string,
    ) {
        return this.service.getLocalizedFilters({ categoryId, supplierId, depositoId }, request.user);
    }

    @Get('templates')
    getTemplates(@Query('categoryId') categoryId?: string) {
        return this.service.getTemplates(categoryId);
    }

    @Post('templates')
    @Roles('ADMIN', 'SUPERVISOR', 'OPERARIO')
    @Sectors('CALIDAD')
    createTemplate(@Body() body: { categoryId: string; nombre: string; descripcion?: string | null; orden?: number }) {
        return this.service.createTemplate(body);
    }

    @Patch('templates/:id')
    @Roles('ADMIN', 'SUPERVISOR', 'OPERARIO')
    @Sectors('CALIDAD')
    updateTemplate(
        @Param('id') id: string,
        @Body() body: { nombre?: string; descripcion?: string | null; orden?: number; activo?: boolean },
    ) {
        return this.service.updateTemplate(id, body);
    }

    @Delete('templates/:id')
    @Roles('ADMIN', 'SUPERVISOR', 'OPERARIO')
    @Sectors('CALIDAD')
    deleteTemplate(@Param('id') id: string) {
        return this.service.deleteTemplate(id);
    }

    @Get('cotton-containers')
    getCottonContainers(
        @Request() request: any,
        @Query('color') color?: 'ALL' | 'BLANCO' | 'NEGRO',
        @Query('q') q?: string,
        @Query('depositoId') depositoId?: string,
    ) {
        return this.service.getCottonContainers({ color: color || 'ALL', q, depositoId }, request.user);
    }

    @Patch('consumption-order')
    @Roles('ADMIN', 'SUPERVISOR', 'OPERARIO')
    @Sectors('CALIDAD')
    updateConsumptionOrder(
        @Body() body: { items: Array<{ batchId: string; consumptionOrder: number | null }> },
    ) {
        return this.service.updateConsumptionOrder(body?.items || []);
    }

    @Get()
    findAll(
        @Request() request: any,
        @Query('page') page?: string,
        @Query('pageSize') pageSize?: string,
        @Query('status') status?: BatchQualityStatus,
        @Query('inspectionStatus') inspectionStatus?: BatchInspectionStatus,
        @Query('q') q?: string,
        @Query('depositoId') depositoId?: string,
        @Query('categoryId') categoryId?: string,
        @Query('supplierId') supplierId?: string,
        @Query('itemId') itemId?: string,
    ) {
        if (status && !Object.values(BatchQualityStatus).includes(status)) {
            throw new BadRequestException('Estado de Calidad inválido.');
        }
        if (inspectionStatus && !Object.values(BatchInspectionStatus).includes(inspectionStatus)) {
            throw new BadRequestException('Estado de inspección inválido.');
        }
        return this.service.findAll(
            {
                page: Number(page),
                pageSize: Number(pageSize),
                status,
                inspectionStatus,
                q,
                depositoId,
                categoryId,
                supplierId,
                itemId,
            },
            request.user,
        );
    }

    @Patch(':id/release')
    @Roles('ADMIN', 'SUPERVISOR', 'OPERARIO')
    @Sectors('CALIDAD')
    release(@Param('id') id: string, @Body() body: { notes?: string | null }, @Request() request: any) {
        return this.service.release(id, request.user?.username ?? request.user?.id ?? 'Usuario', body.notes, request.user);
    }

    @Patch(':id/inspect')
    @Roles('ADMIN', 'SUPERVISOR', 'OPERARIO')
    @Sectors('CALIDAD')
    inspect(
        @Param('id') id: string,
        @Body()
        body: {
            inspectionStatus: BatchInspectionStatus;
            checks?: BatchQualityCheckItem[];
            notes?: string | null;
            blockStock?: boolean;
        },
        @Request() request: any,
    ) {
        return this.service.inspect(id, request.user?.username ?? request.user?.id ?? 'Usuario', body, request.user);
    }
}
