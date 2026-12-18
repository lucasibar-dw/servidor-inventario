import { Controller, Get, Post, Patch, Delete, Body, Param, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../../../infrastructure/auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../../../infrastructure/auth/guards/roles.guard';
import { Roles } from '../../../../infrastructure/auth/decorators/roles.decorator';
import { Sectors } from '../../../../infrastructure/auth/decorators/sectors.decorator';
import { CurrentUser } from '../../../../infrastructure/auth/decorators/current-user.decorator';
import {
    RemitoEntradaService,
    CreateRemitoEntradaDto,
    UpdateRemitoEntradaDto,
    SplitRemitoLineLotDto,
} from '../../application/services/remito-entrada.service';

@Controller('remitos-entrada')
@UseGuards(JwtAuthGuard, RolesGuard)
@Sectors('DEPOSITO', 'COMPRAS')
export class RemitosEntradaController {
    constructor(private readonly service: RemitoEntradaService) { }

    @Get()
    findAll(@Query('limit') limit?: string) {
        const parsedLimit = limit ? Number(limit) : undefined;
        return this.service.findAll(Number.isFinite(parsedLimit) && parsedLimit! > 0 ? parsedLimit : undefined);
    }

    @Get(':id/impact')
    getImpact(@Param('id') id: string) {
        return this.service.getImpact(id);
    }

    @Get(':id')
    findOne(@Param('id') id: string) {
        return this.service.findOne(id);
    }

    @Post()
    create(
        @CurrentUser() user: { id: string },
        @Body() dto: CreateRemitoEntradaDto,
    ) {
        return this.service.create({ ...dto, userId: user.id });
    }

    @Patch(':id')
    @Roles('ADMIN', 'SUPERVISOR')
    update(
        @Param('id') id: string,
        @CurrentUser() user: { id: string },
        @Body() dto: UpdateRemitoEntradaDto,
    ) {
        return this.service.update(id, dto, user?.id);
    }

    @Post(':id/lines/:movementId/split-lot')
    @Roles('ADMIN', 'SUPERVISOR')
    splitLineLot(
        @Param('id') id: string,
        @Param('movementId') movementId: string,
        @CurrentUser() user: { id: string },
        @Body() dto: SplitRemitoLineLotDto,
    ) {
        return this.service.splitLineLot(id, movementId, dto, user?.id);
    }

    @Delete('line/:movementId')
    @Roles('ADMIN', 'SUPERVISOR')
    removeLine(@Param('movementId') movementId: string) {
        return this.service.removeLine(movementId);
    }

    @Delete(':id')
    @Roles('ADMIN', 'SUPERVISOR')
    remove(
        @Param('id') id: string,
        @CurrentUser() user: { id: string },
        @Query('fromCurrentPositions') fromCurrentPositions?: string,
        @Query('keepConsumptions') keepConsumptions?: string,
    ) {
        return this.service.remove(id, {
            fromCurrentPositions: fromCurrentPositions === 'true',
            keepConsumptions: keepConsumptions === 'true',
            userId: user?.id,
        });
    }
}
