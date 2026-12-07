import { Controller, Get, Post, Put, Delete, Body, Param, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../../../infrastructure/auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../../../infrastructure/auth/guards/roles.guard';
import { Roles } from '../../../../infrastructure/auth/decorators/roles.decorator';
import { BoxTypesService } from '../../application/services/box-types.service';

@Controller('box-types')
@UseGuards(JwtAuthGuard, RolesGuard)
export class BoxTypesController {
    constructor(private readonly service: BoxTypesService) { }

    @Get()
    findAll() {
        return this.service.findAll();
    }

    @Get(':id')
    findOne(@Param('id') id: string) {
        return this.service.findOne(id);
    }

    @Post()
    @Roles('ADMIN', 'SUPERVISOR')
    create(@Body() dto: {
        nombre: string;
        largoCm: number;
        anchoCm: number;
        altoCm: number;
        capacidadKilos?: number;
    }) {
        return this.service.create(dto);
    }

    @Put(':id')
    @Roles('ADMIN', 'SUPERVISOR')
    update(@Param('id') id: string, @Body() dto: any) {
        return this.service.update(id, dto);
    }

    @Delete(':id')
    @Roles('ADMIN', 'SUPERVISOR')
    remove(@Param('id') id: string) {
        return this.service.remove(id);
    }
}
