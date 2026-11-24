import { Entity, Column, PrimaryGeneratedColumn, ManyToOne, JoinColumn, CreateDateColumn, Index } from 'typeorm';
import { ItemCategoryEntity } from '../../../../config/infrastructure/persistence/entities/item-category.entity';

@Entity('quality_test_templates')
@Index('IDX_quality_test_templates_category', ['categoryId', 'activo'])
export class QualityTestTemplateEntity {
    @PrimaryGeneratedColumn('uuid')
    id: string;

    @Column({ name: 'categoryId', type: 'uuid' })
    categoryId: string;

    @ManyToOne(() => ItemCategoryEntity, { onDelete: 'CASCADE' })
    @JoinColumn({ name: 'categoryId' })
    category: ItemCategoryEntity;

    @Column({ type: 'varchar', length: 150 })
    nombre: string;

    @Column({ type: 'text', nullable: true })
    descripcion: string | null;

    @Column({ type: 'int', default: 0 })
    orden: number;

    @Column({ type: 'boolean', default: true })
    activo: boolean;

    @CreateDateColumn()
    createdAt: Date;
}
