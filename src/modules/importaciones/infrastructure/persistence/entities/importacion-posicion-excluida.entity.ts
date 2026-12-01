import {
    Entity,
    Column,
    PrimaryGeneratedColumn,
    CreateDateColumn,
    ManyToOne,
    JoinColumn,
    Index,
    Unique,
} from 'typeorm';
import { DocumentoEntity } from '../../../../warehouse/infrastructure/persistence/entities/documento.entity';
import { PositionEntity } from '../../../../warehouse/infrastructure/persistence/entities/depot.entity';
import { UserEntity } from '../../../../config/infrastructure/persistence/entities/user.entity';

@Entity('importaciones_posiciones_excluidas')
@Unique('UQ_importaciones_doc_pos', ['documentoId', 'posicionId'])
@Index('IDX_importaciones_excluidas_doc', ['documentoId'])
export class ImportacionPosicionExcluidaEntity {
    @PrimaryGeneratedColumn('uuid')
    id: string;

    @Column('uuid')
    documentoId: string;

    @Column('uuid')
    posicionId: string;

    @Column({ type: 'uuid', nullable: true })
    userId: string | null;

    @Column({ type: 'text', nullable: true })
    motivo: string | null;

    @ManyToOne(() => DocumentoEntity, { onDelete: 'CASCADE' })
    @JoinColumn({ name: 'documentoId' })
    documento: DocumentoEntity;

    @ManyToOne(() => PositionEntity, { onDelete: 'CASCADE' })
    @JoinColumn({ name: 'posicionId' })
    posicion: PositionEntity;

    @ManyToOne(() => UserEntity, { onDelete: 'SET NULL' })
    @JoinColumn({ name: 'userId' })
    user: UserEntity;

    @CreateDateColumn()
    createdAt: Date;
}
