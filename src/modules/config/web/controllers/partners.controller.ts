import { Controller, Get, Post, Put, Delete, Body, Param, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../../../infrastructure/auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../../../infrastructure/auth/guards/roles.guard';
import { Roles } from '../../../../infrastructure/auth/decorators/roles.decorator';
import { PartnersService } from '../../application/services/partners.service';
import { PartnerOrigen, PartnerType } from '../../infrastructure/persistence/entities/partner.entity';

@Controller('partners')
@UseGuards(JwtAuthGuard, RolesGuard)
export class PartnersController {
    constructor(private readonly service: PartnersService) { }

    @Get()
    findAll(@Query('type') type?: string, @Query('q') q?: string, @Query('origen') origen?: string) {
        return this.service.findAll(type, q, origen);
    }

    @Get(':id')
    findOne(@Param('id') id: string) {
        return this.service.findOne(id);
    }

    @Post()
    @Roles('ADMIN', 'SUPERVISOR')
    create(@Body() dto: {
        name: string;
        type?: PartnerType;
        origen?: PartnerOrigen;
        taxId?: string;
        email?: string;
        phone?: string;
        address?: string;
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
