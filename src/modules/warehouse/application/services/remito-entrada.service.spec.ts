import { BadRequestException } from '@nestjs/common';
import { RemitoEntradaService } from './remito-entrada.service';
import { DocumentoEntity, DocumentoStatus, TipoDocumento } from '../../infrastructure/persistence/entities/documento.entity';
import { MovimientoEntity, MovimientoStatus, TipoMovimiento } from '../../infrastructure/persistence/entities/movimiento.entity';
import { BatchEntity, BatchInspectionStatus, BatchQualityStatus } from '../../infrastructure/persistence/entities/batch.entity';
import { StockBalanceEntity } from '../../infrastructure/persistence/entities/stock-balance.entity';

describe('RemitoEntradaService (edit, split lot & smart cancel)', () => {
    const docId = 'doc-1';
    const movId = 'mov-1';
    const itemId = 'item-1';
    const oldBatchId = 'batch-old';
    const posEntradaId = 'pos-entrada';
    const posRackId = 'pos-rack';
    const depotId = 'depot-1';

    function createHarness() {
        const doc: any = {
            id: docId,
            tipo: TipoDocumento.REMITO_ENTRADA,
            numero: 'R-0001',
            fecha: '2026-12-01',
            partnerId: 'sup-1',
            depositoId: depotId,
            status: DocumentoStatus.ACTIVO,
            observaciones: null,
        };

        const originalBatch: any = {
            id: oldBatchId,
            itemId,
            lotNumber: 'L-100',
            supplierId: 'sup-1',
            expirationDate: null,
            productionDate: null,
            qualityStatus: BatchQualityStatus.RELEASED,
            inspectionStatus: BatchInspectionStatus.SIN_TESTEAR,
            qualityChecks: null,
            qualityTestedAt: null,
            qualityTestedBy: null,
            qualityNotes: null,
            observaciones: null,
        };

        const originalMov: any = {
            id: movId,
            documentoId: docId,
            documentoNumero: 'R-0001',
            tipo: TipoMovimiento.REMITO_ENTRADA,
            status: MovimientoStatus.ACTIVO,
            posicionId: posEntradaId,
            itemId,
            lotId: oldBatchId,
            qtyPrincipal: 5000,
            qtySecundaria: 5,
            fecha: '2026-12-01',
            userId: 'user-1',
            observaciones: null,
        };

        const consumoMov: any = {
            id: 'mov-salida-1',
            documentoId: 'doc-salida-1',
            documentoNumero: 'RS-0010',
            tipo: TipoMovimiento.REMITO_SALIDA,
            status: MovimientoStatus.ACTIVO,
            posicionId: posRackId,
            itemId,
            lotId: oldBatchId,
            qtyPrincipal: 1000,
            qtySecundaria: 1,
            fecha: '2026-12-02',
            observaciones: null,
        };

        const balances: any[] = [
            {
                id: 'bal-1',
                depositoId: depotId,
                posicionId: posRackId,
                posicion: { id: posRackId, codigo: 'A1', depot: { nombre: 'Depósito 1' } },
                itemId,
                lotId: oldBatchId,
                qtyPrincipal: 4000,
                qtySecundaria: 4,
            },
        ];

        const batches = new Map<string, any>([[oldBatchId, originalBatch]]);
        const insertedExtraMovs: any[] = [];
        const updatedMovs: any[] = [];
        const registeredMovs: any[] = [];
        let batchCounter = 1;

        const qbInsert = {
            insert: jest.fn().mockReturnThis(),
            into: jest.fn().mockReturnThis(),
            values: jest.fn((rows) => {
                insertedExtraMovs.push(...rows);
                return qbInsert;
            }),
            execute: jest.fn(async () => ({})),
        };

        const manager: any = {
            findOne: jest.fn(async (entity, opts) => {
                if (entity === DocumentoEntity) {
                    if (opts?.where?.id && typeof opts.where.id === 'string' && opts.where.id === docId) return doc;
                    return null;
                }
                if (entity === MovimientoEntity) {
                    if (opts?.where?.id === movId) return originalMov;
                    if (opts?.where?.id === consumoMov.id) return consumoMov;
                    return null;
                }
                if (entity === BatchEntity) {
                    if (opts?.where?.id) return batches.get(opts.where.id) ?? null;
                    if (opts?.where?.lotNumber) {
                        for (const b of batches.values()) {
                            if (b.itemId === opts.where.itemId && b.lotNumber === opts.where.lotNumber) return b;
                        }
                        return null;
                    }
                }
                return null;
            }),
            find: jest.fn(async (entity) => {
                if (entity === StockBalanceEntity) return balances;
                if (entity === MovimientoEntity) return [originalMov];
                return [];
            }),
            count: jest.fn(async () => 0),
            create: jest.fn((_entity, data) => ({ ...data })),
            save: jest.fn(async (entity, data) => {
                if (entity === BatchEntity && !data.id) {
                    const created = { ...data, id: `batch-new-${batchCounter++}` };
                    batches.set(created.id, created);
                    return created;
                }
                return data;
            }),
            update: jest.fn(async (_entity, id, patch) => {
                updatedMovs.push({ id, patch });
                if (id === movId) Object.assign(originalMov, patch);
                return { affected: 1 };
            }),
            createQueryBuilder: jest.fn(() => qbInsert),
        };

        const dataSource: any = {
            transaction: jest.fn(async (cb) => cb(manager)),
        };

        const docRepo: any = {
            findOne: jest.fn(async () => doc),
        };
        const movRepo: any = {
            find: jest.fn(async () => [originalMov]),
        };
        const movimientosService: any = {
            registrar: jest.fn(async (dto) => {
                registeredMovs.push(dto);
                return { id: `reg-${registeredMovs.length}`, ...dto };
            }),
            cancelar: jest.fn(async () => ({})),
        };

        const service = new RemitoEntradaService(
            docRepo,
            movRepo,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            movimientosService,
            {} as any,
            { isQuarantineEnabled: jest.fn(async () => false) } as any,
            dataSource,
        );

        return {
            service,
            doc,
            originalMov,
            originalBatch,
            consumoMov,
            balances,
            batches,
            registeredMovs,
            insertedExtraMovs,
            updatedMovs,
        };
    }

    it('subdivides a partially consumed lot into real batches, reassigns consumption, and never emits REMITO_SALIDA', async () => {
        const h = createHarness();

        await h.service.splitLineLot(
            docId,
            movId,
            {
                allocations: [
                    { lotNumber: 'L-101', qtyPrincipal: 2500, qtySecundaria: 2, posicionId: posRackId },
                    { lotNumber: 'L-102', qtyPrincipal: 1500, qtySecundaria: 2, posicionId: posRackId },
                ],
                reassignConsumptions: [
                    { movementId: h.consumoMov.id, lotNumber: 'L-101' },
                ],
            },
            'user-1',
        );

        // Debe registrar AJUSTE_RESTA + AJUSTE_SUMA para cada nueva partida, nunca REMITO_SALIDA
        expect(h.registeredMovs.every((m) => m.tipo === TipoMovimiento.AJUSTE_RESTA || m.tipo === TipoMovimiento.AJUSTE_SUMA)).toBe(true);
        expect(h.registeredMovs.filter((m) => m.tipo === TipoMovimiento.AJUSTE_RESTA).reduce((s, m) => s + m.qtyPrincipal, 0)).toBe(4000);
        expect(h.registeredMovs.filter((m) => m.tipo === TipoMovimiento.AJUSTE_SUMA).reduce((s, m) => s + m.qtyPrincipal, 0)).toBe(4000);

        // El consumo previo fue reasignado a L-101 sin cambiar cantidad
        const batch101 = Array.from(h.batches.values()).find((b) => b.lotNumber === 'L-101');
        const batch102 = Array.from(h.batches.values()).find((b) => b.lotNumber === 'L-102');
        expect(batch101).toBeDefined();
        expect(batch102).toBeDefined();
        expect(h.consumoMov.lotId).toBe(batch101.id);
        expect(h.consumoMov.qtyPrincipal).toBe(1000);

        // El remito de entrada queda con 3500 kg en L-101 (2500 stock + 1000 consumo) y 1500 kg en L-102
        expect(h.originalMov.lotId).toBe(batch101.id);
        expect(h.originalMov.qtyPrincipal).toBe(3500);
        expect(h.insertedExtraMovs).toHaveLength(1);
        expect(h.insertedExtraMovs[0]).toEqual(expect.objectContaining({
            tipo: TipoMovimiento.REMITO_ENTRADA,
            lotId: batch102.id,
            qtyPrincipal: 1500,
            documentoId: docId,
        }));
    });

    it('rejects splitLineLot when allocations do not match available stock', async () => {
        const h = createHarness();

        await expect(
            h.service.splitLineLot(docId, movId, {
                allocations: [
                    { lotNumber: 'L-101', qtyPrincipal: 2000 },
                    { lotNumber: 'L-102', qtyPrincipal: 1000 },
                ],
            }),
        ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('renames a lot in-place during update when exclusive to the remito, and rejects reducing qty below consumed', async () => {
        const h = createHarness();

        // Renombre limpio
        await h.service.update(docId, {
            lines: [{ movementId: movId, lotNumber: 'L-100-CORREGIDO' }],
        }, 'user-1');
        expect(h.originalBatch.lotNumber).toBe('L-100-CORREGIDO');
        expect(h.registeredMovs).toHaveLength(0);

        // Intentar bajar de 5000 a 500 cuando solo quedan 4000 (ya se consumieron 1000) -> debe rechazar
        await expect(
            h.service.update(docId, {
                lines: [{ movementId: movId, qtyPrincipal: 500 }],
            }, 'user-1'),
        ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('smart remove blocks partial-consumption cancel unless keepConsumptions is true, and then uses ANULACION_ENTRADA for remaining stock only', async () => {
        const h = createHarness();

        // Sin keepConsumptions -> rechaza porque faltan 1000 kg consumidos
        await expect(
            h.service.remove(docId, { fromCurrentPositions: true, keepConsumptions: false }),
        ).rejects.toBeInstanceOf(BadRequestException);

        // Reset status tras rollback simulado
        h.doc.status = DocumentoStatus.ACTIVO;
        h.originalMov.status = MovimientoStatus.ACTIVO;

        // Con keepConsumptions -> retira solo los 4000 kg remanentes como ANULACION_ENTRADA
        await h.service.remove(docId, { fromCurrentPositions: true, keepConsumptions: true, userId: 'user-1' });
        expect(h.doc.status).toBe(DocumentoStatus.ANULADO);
        expect(h.registeredMovs).toHaveLength(1);
        expect(h.registeredMovs[0]).toEqual(expect.objectContaining({
            tipo: TipoMovimiento.ANULACION_ENTRADA,
            posicionId: posRackId,
            qtyPrincipal: 4000,
            qtySecundaria: 4,
        }));
    });
});
