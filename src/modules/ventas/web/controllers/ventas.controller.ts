import {
    Controller,
    Get,
    Post,
    Patch,
    Param,
    Query,
    Body,
    UseGuards,
    UseInterceptors,
    UploadedFile,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { JwtAuthGuard } from '../../../../infrastructure/auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../../../infrastructure/auth/guards/roles.guard';
import { Roles } from '../../../../infrastructure/auth/decorators/roles.decorator';
import { Sectors } from '../../../../infrastructure/auth/decorators/sectors.decorator';
import {
    VentasService,
    FiltrosPedidosDto,
    CrearPedidoDto,
    AvanceEstadioDto,
    EmitirRemitoDto,
} from '../../application/services/ventas.service';

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('ventas')
export class VentasController {
    constructor(private readonly ventasService: VentasService) { }

    @Get('pedidos')
    async listarPedidos(
        @Query('cliente') cliente?: string,
        @Query('estado') estado?: string,
        @Query('search') search?: string,
        @Query('soloPendientes') soloPendientes?: string,
        @Query('soloSinEstructura') soloSinEstructura?: string,
        @Query('page') page?: string,
        @Query('limit') limit?: string,
    ) {
        const filtros: FiltrosPedidosDto = {
            cliente,
            estado,
            search,
            soloPendientes: soloPendientes === 'true',
            soloSinEstructura: soloSinEstructura === 'true',
            page: page ? Number(page) : 1,
            limit: limit ? Number(limit) : 50,
        };
        return this.ventasService.listarPedidos(filtros);
    }

    @Get('pedidos/:id')
    async obtenerPedidoPorId(@Param('id') id: string) {
        return this.ventasService.obtenerPedidoPorId(id);
    }

    @Post('pedidos')
    @Roles('ADMIN', 'SUPERVISOR', 'OPERARIO')
    @Sectors('VENTAS', 'PRODUCCION')
    async crearPedido(@Body() dto: CrearPedidoDto) {
        return this.ventasService.crearPedido(dto);
    }

    @Patch('pedidos/:id/avance')
    @Roles('ADMIN', 'SUPERVISOR', 'OPERARIO')
    @Sectors('VENTAS', 'PRODUCCION')
    async registrarAvanceEstadio(
        @Param('id') id: string,
        @Body() dto: AvanceEstadioDto,
    ) {
        return this.ventasService.registrarAvanceEstadio(id, dto);
    }

    @Patch('pedidos/:id/remito')
    @Roles('ADMIN', 'SUPERVISOR', 'OPERARIO')
    @Sectors('VENTAS', 'DEPOSITO')
    async emitirRemitoSalida(
        @Param('id') id: string,
        @Body() dto: EmitirRemitoDto,
    ) {
        return this.ventasService.emitirRemitoSalida(id, dto);
    }

    @Post('importar-excel')
    @Roles('ADMIN', 'SUPERVISOR')
    @Sectors('VENTAS', 'PRODUCCION')
    @UseInterceptors(
        FileInterceptor('file', {
            storage: memoryStorage(),
            limits: { fileSize: 8 * 1024 * 1024 },
        }),
    )
    async importarExcel(
        @UploadedFile() file?: Express.Multer.File,
    ) {
        const buffer = file?.buffer;
        if (file) (file as any).buffer = null;
        return this.ventasService.importarDesdeConsolidado(buffer);
    }

    @Post('importar-filas')
    @Roles('ADMIN', 'SUPERVISOR')
    @Sectors('VENTAS', 'PRODUCCION')
    async importarFilas(
        @Body() body: { filas?: Record<string, any>[] },
    ) {
        return this.ventasService.importarDesdeFilas(body?.filas || []);
    }

    @Get('articulos-sin-estructura')
    async listarArticulosSinEstructura() {
        return this.ventasService.listarArticulosSinEstructura();
    }

    @Get('movimientos')
    async listarMovimientos(
        @Query('pedidoId') pedidoId?: string,
        @Query('search') search?: string,
        @Query('page') page?: string,
        @Query('limit') limit?: string,
    ) {
        return this.ventasService.listarMovimientos({
            pedidoId,
            search,
            page: page ? Number(page) : 1,
            limit: limit ? Number(limit) : 50,
        });
    }
}
