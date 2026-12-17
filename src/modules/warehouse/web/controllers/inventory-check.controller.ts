import { Controller, Get, Post, Patch, Param, Body, Query, UseGuards } from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../../../infrastructure/auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../../../infrastructure/auth/guards/roles.guard';
import { CurrentUser } from '../../../../infrastructure/auth/decorators/current-user.decorator';
import { Roles } from '../../../../infrastructure/auth/decorators/roles.decorator';
import { InventoryCheckService, ApplyCheckActionDto, SubmitBulkCheckDto } from '../../application/services/inventory-check.service';
import { InventoryCheckDiscrepancy } from '../../infrastructure/persistence/entities/inventory-check.entity';

@ApiTags('Warehouse/InventoryChecks')
@ApiBearerAuth()
@Controller('inventory-checks')
@UseGuards(JwtAuthGuard, RolesGuard)
export class InventoryCheckController {
    constructor(private readonly service: InventoryCheckService) {}

    @Post()
    @Roles('SUPERVISOR', 'ADMIN', 'OPERARIO')
    @ApiOperation({ summary: 'Create a new inventory check session for a depot with optional filters' })
    create(
        @CurrentUser() user: { id: string },
        @Body() body: {
            depositoId: string;
            categoryId?: string;
            supplierId?: string;
            itemId?: string;
            titulo?: string;
            observaciones?: string;
            forceClosePrevious?: boolean;
        }
    ) {
        return this.service.create(
            body.depositoId,
            user.id,
            {
                categoryId: body.categoryId,
                supplierId: body.supplierId,
                itemId: body.itemId,
                titulo: body.titulo,
                observaciones: body.observaciones,
            },
            Boolean(body.forceClosePrevious),
        );
    }

    @Post('submit-bulk')
    @Roles('SUPERVISOR', 'ADMIN', 'OPERARIO')
    @ApiOperation({ summary: 'Submit a completed inventory check in a single bulk request (only saving issue/observed rows)' })
    submitBulk(
        @CurrentUser() user: { id: string },
        @Body() body: SubmitBulkCheckDto,
    ) {
        return this.service.submitBulk(user.id, body);
    }

    @Get()
    @ApiOperation({ summary: 'List inventory checks' })
    findAll(
        @Query('depositoId') depositoId?: string,
        @Query('categoryId') categoryId?: string,
        @Query('supplierId') supplierId?: string,
        @Query('itemId') itemId?: string,
        @Query('status') status?: string,
        @Query('desde') desde?: string,
        @Query('hasta') hasta?: string,
    ) {
        return this.service.findAll({ depositoId, categoryId, supplierId, itemId, status, desde, hasta });
    }

    @Get('analytics')
    @ApiOperation({ summary: 'Get executive dashboard analytics for inventory checks' })
    getDashboardAnalytics() {
        return this.service.getDashboardAnalytics();
    }

    @Get(':id')
    @ApiOperation({ summary: 'Get a specific inventory check by ID with items' })
    findOne(@Param('id') id: string) {
        return this.service.findOne(id);
    }

    @Patch(':id/items/:itemId')
    @Roles('SUPERVISOR', 'ADMIN', 'OPERARIO')
    @ApiOperation({ summary: 'Update a specific item tag, observations and discrepancy data' })
    updateItem(
        @Param('id') checkId: string,
        @Param('itemId') itemId: string,
        @Body() body: {
            tag: string;
            observacion?: string | null;
            notaLibre?: string | null;
            realQtyPrincipal?: number | null;
            realQtySecundaria?: number | null;
            discrepancyData?: InventoryCheckDiscrepancy | null;
        }
    ) {
        return this.service.updateItem(checkId, itemId, body);
    }

    @Patch(':id/complete')
    @Roles('SUPERVISOR', 'ADMIN', 'OPERARIO')
    @ApiOperation({ summary: 'Mark an inventory check as completed and compact non-issue rows' })
    complete(
        @Param('id') id: string,
        @Body() body?: { titulo?: string | null; observaciones?: string | null },
    ) {
        return this.service.complete(id, body);
    }

    @Post(':id/apply-changes')
    @Roles('SUPERVISOR', 'ADMIN', 'OPERARIO')
    @ApiOperation({ summary: 'Apply explicitly selected stock adjustments and transfers from an inventory check' })
    applyChanges(
        @Param('id') id: string,
        @CurrentUser() user: any,
        @Body() body: { actions: ApplyCheckActionDto[] },
    ) {
        return this.service.applyChanges(id, user, body.actions || []);
    }

    @Get(':id/report')
    @ApiOperation({ summary: 'Get a summary report of the inventory check' })
    getReport(@Param('id') id: string) {
        return this.service.getReport(id);
    }
}
