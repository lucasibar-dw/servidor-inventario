import { Controller, Get, Post, Put, Delete, Body, Param, Query, UseGuards, Request } from '@nestjs/common';
import { JwtAuthGuard } from '../../../../infrastructure/auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../../../infrastructure/auth/guards/roles.guard';
import { Roles } from '../../../../infrastructure/auth/decorators/roles.decorator';
import { CategoriesService } from '../../application/services/categories.service';

@Controller('items/categories')
@UseGuards(JwtAuthGuard, RolesGuard)
export class CategoriesController {
    constructor(private readonly service: CategoriesService) { }

    @Get()
    findAll(@Request() req: any, @Query('depositoId') depositoId?: string) {
        return this.service.findAll(req.user, depositoId);
    }

    @Post()
    @Roles('ADMIN', 'SUPERVISOR')
    create(@Body() dto: { nombre: string; depositoId: string; minimo?: number; maximo?: number }) {
        return this.service.create(dto);
    }

    @Put(':id')
    @Roles('ADMIN', 'SUPERVISOR')
    update(@Param('id') id: string, @Body() dto: { nombre?: string; minimo?: number; maximo?: number; activo?: boolean }) {
        return this.service.update(id, dto);
    }

    @Delete(':id')
    @Roles('ADMIN', 'SUPERVISOR')
    remove(@Param('id') id: string) {
        return this.service.remove(id);
    }
}
