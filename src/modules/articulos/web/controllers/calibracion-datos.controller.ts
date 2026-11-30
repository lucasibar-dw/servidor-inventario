import {
    Controller,
    Get,
    Post,
    Body,
    UseGuards,
    UseInterceptors,
    UploadedFile,
    BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { JwtAuthGuard } from '../../../../infrastructure/auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../../../infrastructure/auth/guards/roles.guard';
import { Sectors } from '../../../../infrastructure/auth/decorators/sectors.decorator';
import { CalibracionDatosService, PesoConoRegla } from '../../application/services/calibracion-datos.service';

@UseGuards(JwtAuthGuard, RolesGuard)
@Sectors('DESARROLLO', 'PRODUCCION')
@Controller('articulos/calibracion')
export class CalibracionDatosController {
    constructor(private readonly service: CalibracionDatosService) {}

    @Get('resumen')
    async getResumenAuditoria() {
        return this.service.getResumenAuditoria();
    }

    @Post('susi/aplicar')
    async aplicarCodigosSusi(@Body() body: { matches: Array<{ articuloId: string; codigoSusi: string }> }) {
        return this.service.aplicarCodigosSusi(body?.matches || []);
    }

    @Post('pesos-cono/aplicar-estandar')
    async aplicarPesosCono(@Body() body: { reglas: PesoConoRegla[] }) {
        return this.service.aplicarPesosConoEstandar(body?.reglas || []);
    }

    @Post('csv-control-gestion/previsualizar')
    @UseInterceptors(
        FileInterceptor('file', {
            storage: memoryStorage(),
            limits: { fileSize: 60 * 1024 * 1024 },
            fileFilter: (_req, file, cb) => {
                if (
                    file.originalname.toLowerCase().endsWith('.csv') ||
                    file.mimetype === 'text/csv' ||
                    file.mimetype === 'application/vnd.ms-excel'
                ) {
                    cb(null, true);
                } else {
                    cb(new BadRequestException('Solo se permiten archivos .csv de Control de Gestión.'), false);
                }
            },
        }),
    )
    async previsualizarCsv(@UploadedFile() file: Express.Multer.File) {
        if (!file?.buffer) {
            throw new BadRequestException('Debés subir el archivo CONTROL DE GESTION - CARGA.csv.');
        }
        return this.service.previsualizarCsvControlGestion(file.buffer);
    }

    @Post('csv-control-gestion/previsualizar-resumen')
    async previsualizarResumenCsv(
        @Body()
        body: {
            filasTejeduria: number;
            filasConTiempoValido: number;
            grupos: Array<{
                a: string;
                m: number;
                med: number;
                std: number | null;
                min: number;
                max: number;
                n: number;
                ef: number | null;
                da: boolean;
                tri: boolean;
            }>;
        },
    ) {
        return this.service.previsualizarResumenCsv(body);
    }

    @Post('csv-control-gestion/aplicar')
    async aplicarCalibracionCsv(
        @Body()
        body: {
            tiempos: Array<{
                articuloId: string;
                machineTypeId: string;
                cycleTimeSeconds: number;
                preferida?: boolean;
            }>;
            susiMatches?: Array<{ articuloId: string; codigoSusi: string }>;
        },
    ) {
        return this.service.aplicarCalibracionCsv(body);
    }
}
