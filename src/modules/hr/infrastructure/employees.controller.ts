import { Controller, Get, Post, Patch, Delete, Body, Param, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../../infrastructure/auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../../infrastructure/auth/guards/roles.guard';
import { Roles } from '../../../infrastructure/auth/decorators/roles.decorator';
import { EmployeesService } from '../application/employees.service';

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('hr/employees')
export class EmployeesController {
    constructor(private readonly employeesService: EmployeesService) {}

    @Get('metrics')
    getMetrics() {
        return this.employeesService.getMetrics();
    }

    @Get('productivity')
    getProductivity(
        @Query('from') from?: string,
        @Query('to') to?: string,
        @Query('shift') shift?: string,
        @Query('legajo') legajo?: string,
    ) {
        return this.employeesService.getProductivity({ from, to, shift, legajo });
    }

    @Get()
    findAll(
        @Query('q') q?: string,
        @Query('active') active?: string,
        @Query('sector') sector?: string,
    ) {
        return this.employeesService.findAll({
            q,
            active: active === undefined ? undefined : active === 'true',
            sector,
        });
    }

    @Get(':id')
    findById(@Param('id') id: string) {
        return this.employeesService.findById(id);
    }

    @Post()
    @Roles('ADMIN', 'SUPERVISOR')
    create(@Body() dto: { legajo: string; fullName?: string; primarySectorCode?: string; sector?: string; subSector?: string; active?: boolean; source?: string }) {
        return this.employeesService.create(dto);
    }

    @Patch(':id')
    @Roles('ADMIN', 'SUPERVISOR')
    update(
        @Param('id') id: string,
        @Body() dto: { legajo?: string; fullName?: string; primarySectorCode?: string; sector?: string; subSector?: string; active?: boolean },
    ) {
        return this.employeesService.update(id, dto);
    }

    @Patch(':id/toggle')
    @Roles('ADMIN', 'SUPERVISOR')
    toggleActive(@Param('id') id: string) {
        return this.employeesService.toggleActive(id);
    }

    @Delete(':id')
    @Roles('ADMIN', 'SUPERVISOR')
    delete(@Param('id') id: string) {
        return this.employeesService.delete(id);
    }
}
