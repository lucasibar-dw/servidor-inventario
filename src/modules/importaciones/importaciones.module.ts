import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DocumentoEntity } from '../warehouse/infrastructure/persistence/entities/documento.entity';
import { MovimientoEntity } from '../warehouse/infrastructure/persistence/entities/movimiento.entity';
import { StockBalanceEntity } from '../warehouse/infrastructure/persistence/entities/stock-balance.entity';
import { PositionEntity } from '../warehouse/infrastructure/persistence/entities/depot.entity';
import { PartnerEntity } from '../config/infrastructure/persistence/entities/partner.entity';
import { ImportacionPosicionExcluidaEntity } from './infrastructure/persistence/entities/importacion-posicion-excluida.entity';
import { ImportacionesService } from './application/services/importaciones.service';
import { ImportacionesController } from './web/controllers/importaciones.controller';

@Module({
    imports: [
        TypeOrmModule.forFeature([
            DocumentoEntity,
            MovimientoEntity,
            StockBalanceEntity,
            PositionEntity,
            PartnerEntity,
            ImportacionPosicionExcluidaEntity,
        ]),
    ],
    controllers: [ImportacionesController],
    providers: [ImportacionesService],
    exports: [ImportacionesService],
})
export class ImportacionesModule {}
