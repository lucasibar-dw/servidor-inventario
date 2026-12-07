import { Controller, Get, Post, Patch, Body, Param, Query, Delete, UseGuards } from '@nestjs/common';
import { CombosCompraService } from '../../application/services/combos-compra.service';
import { JwtAuthGuard } from '../../../../infrastructure/auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../../../infrastructure/auth/guards/roles.guard';
import { Roles } from '../../../../infrastructure/auth/decorators/roles.decorator';
import { Sectors } from '../../../../infrastructure/auth/decorators/sectors.decorator';
import { CurrentUser } from '../../../../infrastructure/auth/decorators/current-user.decorator';

@Controller('combos-compra')
@UseGuards(JwtAuthGuard, RolesGuard)
@Sectors('COMPRAS')
export class CombosCompraController {
    constructor(private readonly combosService: CombosCompraService) { }

    @Post()
    @Roles('ADMIN', 'SUPERVISOR')
    async create(
        @CurrentUser() user: any,
        @Body() dto: { title: string; supplierId?: string | null; itemIds: string[]; depositoId?: string | null; stockMinimo?: number | null; stockMaximo?: number | null },
    ) {
        return this.combosService.create(dto, user);
    }

    @Get()
    async findAll(
        @CurrentUser() user: any,
        @Query('depositoId') depositoId?: string
    ) {
        return this.combosService.findAll(user, depositoId);
    }

    @Get(':id/breakdown')
    async getBreakdown(@CurrentUser() user: any, @Param('id') id: string) {
        return this.combosService.getBreakdown(id, user);
    }

    @Patch(':id')
    @Roles('ADMIN', 'SUPERVISOR')
    async update(
        @CurrentUser() user: any,
        @Param('id') id: string,
        @Body() dto: { title?: string; itemIds?: string[]; depositoId?: string | null; stockMinimo?: number | null; stockMaximo?: number | null },
    ) {
        return this.combosService.update(id, dto, user);
    }

    @Delete(':id')
    @Roles('ADMIN', 'SUPERVISOR')
    async delete(@CurrentUser() user: any, @Param('id') id: string) {
        return this.combosService.delete(id, user);
    }
}
