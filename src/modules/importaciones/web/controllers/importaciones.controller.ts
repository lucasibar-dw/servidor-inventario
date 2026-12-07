import {
    Controller,
    Get,
    Patch,
    Param,
    Query,
    Body,
    UseGuards,
    Request,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../../../infrastructure/auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../../../infrastructure/auth/guards/roles.guard';
import { Roles } from '../../../../infrastructure/auth/decorators/roles.decorator';
import { ImportacionesService } from '../../application/services/importaciones.service';

@Controller('importaciones')
@UseGuards(JwtAuthGuard, RolesGuard)
export class ImportacionesController {
    constructor(private readonly service: ImportacionesService) {}

    @Get('remitos')
    getRemitos(
        @Query('partnerId') partnerId?: string,
        @Query('estado') estado?: string,
        @Query('fechaDesde') fechaDesde?: string,
        @Query('fechaHasta') fechaHasta?: string,
        @Query('q') q?: string,
    ) {
        return this.service.getRemitos({
            partnerId,
            estado,
            fechaDesde,
            fechaHasta,
            q,
        });
    }

    @Get('remitos/:id')
    getRemitoDetalle(@Param('id') id: string) {
        return this.service.getRemitoDetalle(id);
    }

    @Patch('remitos/:id/posiciones/:posicionId/exclusion')
    @Roles('ADMIN', 'SUPERVISOR', 'OPERARIO')
    togglePosicionExcluida(
        @Param('id') id: string,
        @Param('posicionId') posicionId: string,
        @Body() body: { excluir: boolean; motivo?: string },
        @Request() req: any,
    ) {
        const userId = req?.user?.userId || req?.user?.id || null;
        return this.service.togglePosicionExcluida(
            id,
            posicionId,
            Boolean(body?.excluir),
            userId,
            body?.motivo,
        );
    }

    @Get('proveedores')
    getProveedores() {
        return this.service.getProveedores();
    }
}
