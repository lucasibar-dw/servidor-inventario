import { Injectable, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { ArticuloEntity } from '../../infrastructure/persistence/entities/articulo.entity';

export interface PesoConoRegla {
    categoria: string;
    pesoConoKg: number;
    soloSiVacio?: boolean;
}

export interface CsvPropuestaTiempo {
    articuloId: string;
    codigo: string;
    descripcion: string;
    codigoSusi: string | null;
    machineTypeId: string;
    machineTypeName: string;
    actualSeg: number | null;
    actualStatus: string | null;
    actualSource: string | null;
    nuevoSeg: number;
    tiempoTeoricoCsv: number | null;
    minSeg: number;
    maxSeg: number;
    muestras: number;
    eficienciaProm: number | null;
    alimentacionDoble: boolean;
    tricolor: boolean;
    deltaPct: number | null;
    esNuevoRegistro: boolean;
    maquinasEjemplo: number[];
}

export interface CsvPropuestaSusi {
    articuloId: string;
    codigo: string;
    descripcion: string;
    codigoSusiSugerido: string;
    filasEnCsv: number;
}

const DEFAULT_PESOS_CONO: Record<string, number> = {
    ALGODON: 1.0,
    'ALGODON-BLANCO': 1.0,
    'ALGODON-NEGRO': 1.0,
    'POLIESTER/ALGODON': 1.0,
    NYLON: 0.8,
    POLIESTER: 0.8,
    POLYSOFT: 0.8,
    LYCRA: 3.5,
    GOMA: 0.5,
};

function normalizeCodeKey(raw: string | null | undefined): string {
    if (!raw) return '';
    return raw
        .trim()
        .toUpperCase()
        .replace(/[-_\s]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function normalizeCompactKey(raw: string | null | undefined): string {
    if (!raw) return '';
    return raw
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '');
}

function parseCsvLine(line: string, sep: string): string[] {
    const result: string[] = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
            if (inQuotes && line[i + 1] === '"') {
                current += '"';
                i++;
            } else {
                inQuotes = !inQuotes;
            }
        } else if (ch === sep && !inQuotes) {
            result.push(current);
            current = '';
        } else {
            current += ch;
        }
    }
    result.push(current);
    return result;
}

function median(values: number[]): number {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const val = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
    return Math.round(val * 10) / 10;
}

@Injectable()
export class CalibracionDatosService {
    constructor(
        private readonly dataSource: DataSource,
        @InjectRepository(ArticuloEntity)
        private readonly articuloRepo: Repository<ArticuloEntity>,
    ) {}

    /**
     * Auditoría en vivo de calidad de datos para el sector Desarrollo:
     * tiempos, matcheo Susi, pesos de cono, estructuras BOM y subtipos de máquina Der Will.
     */
    async getResumenAuditoria() {
        const [
            tiemposResumen,
            susiStats,
            sinSusiRows,
            bomStats,
            sinEstructuraRows,
            compSinEquivRows,
            outliersBomRows,
            pesosConoRows,
            subtiposDerWill,
        ] = await Promise.all([
            this.dataSource.query(`
                SELECT
                    "timeSource",
                    status,
                    COUNT(*)::int AS cantidad_asignaciones,
                    COUNT(DISTINCT "articuloId")::int AS articulos_distintos,
                    ROUND(AVG("cycleTimeSeconds")::numeric, 1) AS promedio_seg
                FROM articulo_machine_types
                GROUP BY "timeSource", status
                ORDER BY cantidad_asignaciones DESC
            `),
            this.dataSource.query(`
                SELECT
                    COUNT(*)::int AS total_tejido,
                    COUNT(*) FILTER (WHERE "codigoSusi" IS NOT NULL AND TRIM("codigoSusi") <> '')::int AS con_susi,
                    COUNT(*) FILTER (WHERE "codigoSusi" IS NULL OR TRIM("codigoSusi") = '')::int AS sin_susi,
                    COUNT(*) FILTER (WHERE familia IS NOT NULL AND TRIM(familia) <> '')::int AS con_familia
                FROM articulos
                WHERE activo = true AND etapa = 'TEJIDO'
            `),
            this.dataSource.query(`
                SELECT
                    id,
                    codigo,
                    descripcion,
                    modelo,
                    talle,
                    variante,
                    marca,
                    estado
                FROM articulos
                WHERE activo = true
                  AND etapa = 'TEJIDO'
                  AND ("codigoSusi" IS NULL OR TRIM("codigoSusi") = '')
                ORDER BY codigo ASC
                LIMIT 500
            `),
            this.dataSource.query(`
                WITH tej AS (
                    SELECT id, codigo FROM articulos WHERE activo = true AND etapa = 'TEJIDO'
                ),
                bom AS (
                    SELECT "codigoPadre", SUM(cantidad) AS suma_kg
                    FROM articulo_estructuras
                    WHERE activo = true
                    GROUP BY "codigoPadre"
                )
                SELECT
                    COUNT(tej.id)::int AS total_tejido,
                    COUNT(bom."codigoPadre")::int AS con_estructura,
                    (COUNT(tej.id) - COUNT(bom."codigoPadre"))::int AS sin_estructura,
                    ROUND(AVG(bom.suma_kg)::numeric, 3) AS prom_kg_docena
                FROM tej
                LEFT JOIN bom ON bom."codigoPadre" = tej.codigo
            `),
            this.dataSource.query(`
                SELECT a.id, a.codigo, a."codigoSusi", a.descripcion, a.marca, a.talle, a.estado
                FROM articulos a
                LEFT JOIN articulo_estructuras ae ON ae."codigoPadre" = a.codigo AND ae.activo = true
                WHERE a.activo = true AND a.etapa = 'TEJIDO' AND ae.id IS NULL
                ORDER BY a.codigo ASC
                LIMIT 100
            `),
            this.dataSource.query(`
                SELECT
                    ae."codigoComponente" AS "codigoComponente",
                    MAX(ae."descripcionInsumo") AS "descripcionBom",
                    COUNT(DISTINCT ae."codigoPadre")::int AS "articulosAfectados"
                FROM articulo_estructuras ae
                JOIN articulos a ON a.codigo = ae."codigoPadre" AND a.activo = true AND a.etapa = 'TEJIDO'
                LEFT JOIN articulo_item_equivalencias eq
                    ON eq."codigoArticulo" = ae."codigoComponente" AND eq.activo = true
                WHERE ae.activo = true AND eq.id IS NULL
                GROUP BY ae."codigoComponente"
                ORDER BY "articulosAfectados" DESC
                LIMIT 100
            `),
            this.dataSource.query(`
                SELECT
                    a.id,
                    a.codigo,
                    a."codigoSusi",
                    a.descripcion,
                    COUNT(ae.id)::int AS "cantComponentes",
                    ROUND(SUM(ae.cantidad)::numeric, 4) AS "sumaKgDocena"
                FROM articulos a
                JOIN articulo_estructuras ae ON ae."codigoPadre" = a.codigo AND ae.activo = true
                WHERE a.activo = true AND a.etapa = 'TEJIDO'
                GROUP BY a.id, a.codigo, a."codigoSusi", a.descripcion
                HAVING SUM(ae.cantidad) > 2.5 OR SUM(ae.cantidad) < 0.15
                ORDER BY "sumaKgDocena" DESC
                LIMIT 60
            `),
            this.dataSource.query(`
                SELECT
                    COALESCE(ic.nombre, 'SIN CATEGORIA') AS categoria,
                    COUNT(*)::int AS "totalItems",
                    COUNT(*) FILTER (WHERE i."pesoConoKg" IS NOT NULL AND i."pesoConoKg" > 0)::int AS "conPesoCono",
                    COUNT(*) FILTER (WHERE i."pesoConoKg" IS NULL OR i."pesoConoKg" <= 0)::int AS "sinPesoCono",
                    ROUND(AVG(i."pesoConoKg")::numeric, 3) AS "promPesoConoKg"
                FROM items i
                LEFT JOIN item_categories ic ON ic.id = i."categoryId"
                WHERE UPPER(COALESCE(ic.nombre, '')) IN (
                    'ALGODON', 'ALGODON-BLANCO', 'ALGODON-NEGRO', 'POLIESTER/ALGODON',
                    'NYLON', 'POLIESTER', 'POLYSOFT', 'LYCRA', 'GOMA', 'HILADO'
                )
                GROUP BY ic.nombre
                ORDER BY "totalItems" DESC
            `),
            this.dataSource.query(`
                SELECT
                    mt.id,
                    mt.name,
                    mt.marca,
                    mt.modelo,
                    mt.cant_agujas AS "cantAgujas",
                    mt.cilindro,
                    mt.puntera,
                    COUNT(m.id)::int AS "cantMaquinas",
                    MIN(m.number)::int AS "maqMin",
                    MAX(m.number)::int AS "maqMax"
                FROM machine_types mt
                JOIN machines m ON m."typeId" = mt.id
                JOIN plants p ON p.id = m."plantId"
                WHERE mt.category = 'TEJEDURIA'
                  AND LOWER(p.name) LIKE '%der will%'
                  AND mt.marca IS NOT NULL
                GROUP BY mt.id, mt.name, mt.marca, mt.modelo, mt.cant_agujas, mt.cilindro, mt.puntera
                ORDER BY "cantMaquinas" DESC, mt.name ASC
            `),
        ]);

        const articulosSinSusi = (sinSusiRows || []).map((r: any) => {
            const modelo = (r.modelo || '').trim();
            const talle = (r.talle || '').trim();
            let sugerido = '';
            if (modelo && talle) {
                sugerido = `${modelo} ${talle}`;
            } else {
                const parts = String(r.codigo || '').split('_').filter(Boolean);
                if (parts.length >= 2) {
                    sugerido = `${parts[0]} ${parts[1]}`;
                } else {
                    sugerido = String(r.codigo || '');
                }
            }
            return {
                ...r,
                codigoSusiSugerido: sugerido.trim(),
            };
        });

        const pesosCono = (pesosConoRows || []).map((r: any) => {
            const catUpper = String(r.categoria || '').toUpperCase();
            return {
                ...r,
                pesoSugeridoKg: DEFAULT_PESOS_CONO[catUpper] ?? null,
            };
        });

        return {
            tiempos: tiemposResumen || [],
            susi: {
                ...(susiStats?.[0] || { total_tejido: 0, con_susi: 0, sin_susi: 0, con_familia: 0 }),
                pendientes: articulosSinSusi,
            },
            bom: {
                ...(bomStats?.[0] || { total_tejido: 0, con_estructura: 0, sin_estructura: 0, prom_kg_docena: 0 }),
                sinEstructura: sinEstructuraRows || [],
                componentesSinEquivalencia: compSinEquivRows || [],
                outliers: outliersBomRows || [],
            },
            pesosCono,
            subtiposDerWill: subtiposDerWill || [],
        };
    }

    /**
     * Guarda en lote los códigos de Susi sobre artículos TEJIDO.
     */
    async aplicarCodigosSusi(matches: Array<{ articuloId: string; codigoSusi: string }>) {
        if (!Array.isArray(matches) || matches.length === 0) {
            throw new BadRequestException('No se enviaron códigos de Susi para actualizar.');
        }

        let actualizados = 0;
        for (const m of matches) {
            const codigoSusi = (m.codigoSusi || '').trim();
            if (!m.articuloId || !codigoSusi) continue;
            const res = await this.articuloRepo.update({ id: m.articuloId }, { codigoSusi });
            if (res.affected && res.affected > 0) actualizados++;
        }

        return { actualizados };
    }

    /**
     * Aplica pesos de cono estándar por categoría en `items.pesoConoKg`.
     */
    async aplicarPesosConoEstandar(reglas: PesoConoRegla[]) {
        if (!Array.isArray(reglas) || reglas.length === 0) {
            throw new BadRequestException('No se enviaron reglas de peso de cono.');
        }

        let totalActualizados = 0;
        const detalle: Array<{ categoria: string; pesoConoKg: number; actualizados: number }> = [];

        for (const r of reglas) {
            const peso = Number(r.pesoConoKg);
            if (!r.categoria || !Number.isFinite(peso) || peso <= 0) continue;
            const soloSiVacio = r.soloSiVacio !== false;

            const sql = soloSiVacio
                ? `
                    UPDATE items i
                    SET "pesoConoKg" = $1
                    FROM item_categories ic
                    WHERE i."categoryId" = ic.id
                      AND UPPER(ic.nombre) = UPPER($2)
                      AND (i."pesoConoKg" IS NULL OR i."pesoConoKg" <= 0)
                `
                : `
                    UPDATE items i
                    SET "pesoConoKg" = $1
                    FROM item_categories ic
                    WHERE i."categoryId" = ic.id
                      AND UPPER(ic.nombre) = UPPER($2)
                `;

            const res = await this.dataSource.query(sql, [peso, r.categoria.trim()]);
            // PostgreSQL UPDATE via query returns [rows, rowCount] or array
            const count = Array.isArray(res) && typeof res[1] === 'number' ? res[1] : 0;
            totalActualizados += count;
            detalle.push({ categoria: r.categoria, pesoConoKg: peso, actualizados: count });
        }

        return { actualizados: totalActualizados, detalle };
    }

    /**
     * Previsualiza la calibración cruzando CONTROL DE GESTION - CARGA.csv contra:
     * - Las 190 máquinas de Der Will (mapeando MAQUINA -> machineTypeId exacto de los 27 subtipos)
     * - Los artículos TEJIDO de la BD (por codigoSusi o por modelo+talle)
     * - Los tiempos actuales en articulo_machine_types
     */
    async previsualizarCsvControlGestion(buffer: Buffer) {
        if (!buffer || buffer.length === 0) {
            throw new BadRequestException('El archivo CSV está vacío.');
        }

        const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
        const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
        if (lines.length < 2) {
            throw new BadRequestException('El archivo CSV no contiene filas de datos.');
        }

        // Detectar separador (, o ;)
        const headerLine = lines[0];
        const sep = headerLine.split(';').length > headerLine.split(',').length ? ';' : ',';
        const headers = parseCsvLine(headerLine, sep).map((h) => h.trim().toUpperCase());

        const idxOf = (...candidates: string[]) => {
            for (const c of candidates) {
                const i = headers.indexOf(c.toUpperCase());
                if (i !== -1) return i;
            }
            return -1;
        };

        const iSector = idxOf('SECTOR GENERICO', 'NOMBRE SECTOR');
        const iMaquina = idxOf('MAQUINA');
        const iArticulo = idxOf('ARTICULO');
        const iTiempoTej = idxOf('TIEMPO TEJ');
        const iTiempoStd = idxOf('TIEMPO');
        const iEfTej = idxOf('%EFTEJ', '% EF 3', '% EF');
        const iAlim = idxOf('ALIMENTACION');
        const iTricolor = idxOf('TRICOLOR 2', 'TRICOLOR');

        if (iMaquina === -1 || iArticulo === -1 || iTiempoTej === -1) {
            throw new BadRequestException(
                'El CSV no tiene las columnas esperadas (MAQUINA, ARTICULO, tiempo TEJ). Verificá que sea el archivo CONTROL DE GESTION - CARGA.csv.',
            );
        }

        // 1. Cargar mapa de las 190 máquinas de Der Will (Rocotex no se toca)
        const derWillMachines: Array<{
            number: number;
            machineTypeId: string;
            machineTypeName: string;
        }> = await this.dataSource.query(`
            SELECT
                m.number::int AS number,
                mt.id AS "machineTypeId",
                mt.name AS "machineTypeName"
            FROM machines m
            JOIN plants p ON p.id = m."plantId"
            JOIN machine_types mt ON mt.id = m."typeId"
            WHERE mt.category = 'TEJEDURIA'
              AND LOWER(p.name) LIKE '%der will%'
              AND mt.marca IS NOT NULL
        `);

        const machineToType = new Map<number, { id: string; name: string }>();
        for (const m of derWillMachines) {
            machineToType.set(m.number, { id: m.machineTypeId, name: m.machineTypeName });
        }

        // 2. Cargar artículos TEJIDO activos y armar índices de matcheo
        const articulosTejido: Array<{
            id: string;
            codigo: string;
            descripcion: string;
            codigoSusi: string | null;
            modelo: string | null;
            talle: string | null;
            variante: string | null;
        }> = await this.dataSource.query(`
            SELECT id, codigo, descripcion, "codigoSusi", modelo, talle, variante
            FROM articulos
            WHERE activo = true AND etapa = 'TEJIDO'
        `);

        const bySusiNorm = new Map<string, typeof articulosTejido>();
        const bySusiCompact = new Map<string, typeof articulosTejido>();
        const byModeloTalle = new Map<string, typeof articulosTejido>();

        const pushMap = (map: Map<string, typeof articulosTejido>, key: string, art: (typeof articulosTejido)[0]) => {
            if (!key) return;
            const list = map.get(key) || [];
            if (!list.some((x) => x.id === art.id)) list.push(art);
            map.set(key, list);
        };

        for (const art of articulosTejido) {
            if (art.codigoSusi) {
                pushMap(bySusiNorm, normalizeCodeKey(art.codigoSusi), art);
                pushMap(bySusiCompact, normalizeCompactKey(art.codigoSusi), art);
            }
            const mod = (art.modelo || '').trim();
            const tal = (art.talle || '').trim();
            if (mod && tal) {
                pushMap(byModeloTalle, normalizeCodeKey(`${mod} ${tal}`), art);
                pushMap(byModeloTalle, normalizeCompactKey(`${mod}${tal}`), art);
            }
            const parts = art.codigo.split('_').filter(Boolean);
            if (parts.length >= 2) {
                pushMap(byModeloTalle, normalizeCodeKey(`${parts[0]} ${parts[1]}`), art);
                pushMap(byModeloTalle, normalizeCompactKey(`${parts[0]}${parts[1]}`), art);
            }
        }

        // 3. Cargar asignaciones actuales en articulo_machine_types
        const amtRows: Array<{
            articuloId: string;
            machineTypeId: string;
            cycleTimeSeconds: string | null;
            status: string;
            timeSource: string;
        }> = await this.dataSource.query(`
            SELECT "articuloId", "machineTypeId", "cycleTimeSeconds", status, "timeSource"
            FROM articulo_machine_types
        `);

        const currentAmtMap = new Map<
            string,
            { seg: number | null; status: string; source: string }
        >();
        for (const r of amtRows) {
            currentAmtMap.set(`${r.articuloId}__${r.machineTypeId}`, {
                seg: r.cycleTimeSeconds !== null ? Number(r.cycleTimeSeconds) : null,
                status: r.status,
                source: r.timeSource,
            });
        }

        // 4. Recorrer el CSV y acumular por (articuloId, machineTypeId)
        type Bucket = {
            articulo: (typeof articulosTejido)[0];
            machineTypeId: string;
            machineTypeName: string;
            tiemposTej: number[];
            tiemposStd: number[];
            eficiencias: number[];
            alimDoble: boolean;
            tricolor: boolean;
            maquinas: Set<number>;
        };

        const buckets = new Map<string, Bucket>();
        const susiSugerenciasMap = new Map<
            string,
            { articulo: (typeof articulosTejido)[0]; codigoSusi: string; count: number }
        >();
        const unmatchedCounts = new Map<string, { count: number; tiposMaq: Set<string>; tiempos: number[] }>();

        let filasTejeduria = 0;
        let filasConTiempoValido = 0;
        const matchedArticlesSet = new Set<string>();

        for (let i = 1; i < lines.length; i++) {
            const cols = parseCsvLine(lines[i], sep);
            const sec = iSector !== -1 ? (cols[iSector] || '').trim().toUpperCase() : 'TEJEDURIA';
            if (sec && sec !== 'TEJEDURIA') continue;
            filasTejeduria++;

            const artRaw = (cols[iArticulo] || '').trim();
            if (!artRaw || artRaw.toUpperCase() === 'SIN DEFINIR') continue;

            const maqNum = Number((cols[iMaquina] || '').trim());
            const mtInfo = Number.isFinite(maqNum) ? machineToType.get(maqNum) : undefined;
            if (!mtInfo) continue;

            const tTejRaw = (cols[iTiempoTej] || '').trim().replace(',', '.');
            const tTej = Number(tTejRaw);
            if (!Number.isFinite(tTej) || tTej <= 10 || tTej > 1200) continue;
            filasConTiempoValido++;

            const tStdRaw = iTiempoStd !== -1 ? (cols[iTiempoStd] || '').trim().replace(',', '.') : '';
            const tStd = Number(tStdRaw);

            const efRaw = iEfTej !== -1 ? (cols[iEfTej] || '').trim().replace('%', '').replace(',', '.') : '';
            const efNum = Number(efRaw);

            const alim = iAlim !== -1 ? (cols[iAlim] || '').trim().toUpperCase() : '';
            const tric = iTricolor !== -1 ? (cols[iTricolor] || '').trim().toUpperCase() : '';

            // Matchear artículo
            const normKey = normalizeCodeKey(artRaw);
            const compactKey = normalizeCompactKey(artRaw);

            let matchedList = bySusiNorm.get(normKey) || bySusiCompact.get(compactKey);
            let matchedByFallback = false;

            if (!matchedList || matchedList.length === 0) {
                matchedList = byModeloTalle.get(normKey) || byModeloTalle.get(compactKey);
                matchedByFallback = true;
            }

            if (!matchedList || matchedList.length === 0) {
                const u = unmatchedCounts.get(artRaw) || {
                    count: 0,
                    tiposMaq: new Set<string>(),
                    tiempos: [],
                };
                u.count++;
                u.tiposMaq.add(mtInfo.name);
                if (u.tiempos.length < 200) u.tiempos.push(tTej);
                unmatchedCounts.set(artRaw, u);
                continue;
            }

            for (const art of matchedList) {
                matchedArticlesSet.add(art.id);

                if (matchedByFallback && (!art.codigoSusi || !art.codigoSusi.trim())) {
                    const prev = susiSugerenciasMap.get(art.id);
                    if (!prev) {
                        susiSugerenciasMap.set(art.id, { articulo: art, codigoSusi: artRaw, count: 1 });
                    } else {
                        prev.count++;
                    }
                }

                const bKey = `${art.id}__${mtInfo.id}`;
                let bucket = buckets.get(bKey);
                if (!bucket) {
                    bucket = {
                        articulo: art,
                        machineTypeId: mtInfo.id,
                        machineTypeName: mtInfo.name,
                        tiemposTej: [],
                        tiemposStd: [],
                        eficiencias: [],
                        alimDoble: false,
                        tricolor: false,
                        maquinas: new Set<number>(),
                    };
                    buckets.set(bKey, bucket);
                }

                bucket.tiemposTej.push(tTej);
                if (Number.isFinite(tStd) && tStd > 10 && tStd <= 1200) bucket.tiemposStd.push(tStd);
                if (Number.isFinite(efNum) && efNum > 0 && efNum <= 150) bucket.eficiencias.push(efNum);
                if (alim === 'DOBLE') bucket.alimDoble = true;
                if (tric === 'TRICOLOR') bucket.tricolor = true;
                bucket.maquinas.add(maqNum);
            }
        }

        // 5. Construir lista de propuestas
        const propuestasTiempos: CsvPropuestaTiempo[] = [];
        let sumActual = 0;
        let countActual = 0;
        let sumNuevo = 0;

        for (const [bKey, b] of buckets.entries()) {
            const nuevoSeg = median(b.tiemposTej);
            const tiempoTeoricoCsv = b.tiemposStd.length > 0 ? median(b.tiemposStd) : null;
            const minSeg = Math.min(...b.tiemposTej);
            const maxSeg = Math.max(...b.tiemposTej);
            const eficienciaProm =
                b.eficiencias.length > 0
                    ? Math.round((b.eficiencias.reduce((a, c) => a + c, 0) / b.eficiencias.length) * 10) / 10
                    : null;

            const current = currentAmtMap.get(bKey);
            const actualSeg = current?.seg ?? null;
            const deltaPct =
                actualSeg && actualSeg > 0
                    ? Math.round(((nuevoSeg - actualSeg) / actualSeg) * 1000) / 10
                    : null;

            if (actualSeg && actualSeg > 0) {
                sumActual += actualSeg;
                countActual++;
            }
            sumNuevo += nuevoSeg;

            propuestasTiempos.push({
                articuloId: b.articulo.id,
                codigo: b.articulo.codigo,
                descripcion: b.articulo.descripcion,
                codigoSusi: b.articulo.codigoSusi,
                machineTypeId: b.machineTypeId,
                machineTypeName: b.machineTypeName,
                actualSeg,
                actualStatus: current?.status ?? null,
                actualSource: current?.source ?? null,
                nuevoSeg,
                tiempoTeoricoCsv,
                minSeg,
                maxSeg,
                muestras: b.tiemposTej.length,
                eficienciaProm,
                alimentacionDoble: b.alimDoble,
                tricolor: b.tricolor,
                deltaPct,
                esNuevoRegistro: !current,
                maquinasEjemplo: Array.from(b.maquinas).sort((a, c) => a - c).slice(0, 6),
            });
        }

        propuestasTiempos.sort((a, b) => b.muestras - a.muestras);

        const propuestasSusi: CsvPropuestaSusi[] = Array.from(susiSugerenciasMap.values())
            .map((s) => ({
                articuloId: s.articulo.id,
                codigo: s.articulo.codigo,
                descripcion: s.articulo.descripcion,
                codigoSusiSugerido: s.codigoSusi,
                filasEnCsv: s.count,
            }))
            .sort((a, b) => b.filasEnCsv - a.filasEnCsv);

        const noMatcheadosTop = Array.from(unmatchedCounts.entries())
            .map(([codigoCsv, info]) => ({
                codigoCsv,
                filasEnCsv: info.count,
                tiempoMedianaSeg: median(info.tiempos),
                subtiposMaquina: Array.from(info.tiposMaq).slice(0, 3),
            }))
            .sort((a, b) => b.filasEnCsv - a.filasEnCsv)
            .slice(0, 60);

        return {
            resumen: {
                filasTejeduria,
                filasConTiempoValido,
                paresDetectados: propuestasTiempos.length,
                articulosMatcheados: matchedArticlesSet.size,
                codigosCsvSinMatch: unmatchedCounts.size,
                susiNuevosSugeridos: propuestasSusi.length,
                promedioActualSeg: countActual > 0 ? Math.round((sumActual / countActual) * 10) / 10 : null,
                promedioRealCsvSeg:
                    propuestasTiempos.length > 0
                        ? Math.round((sumNuevo / propuestasTiempos.length) * 10) / 10
                        : null,
            },
            propuestasTiempos,
            propuestasSusi,
            noMatcheadosTop,
        };
    }

    /**
     * Versión liviana (ideal para Render / instancias con poca RAM):
     * recibe los pares (ARTICULO, MAQUINA) ya agregados desde el navegador (~300 KB en vez de 32 MB).
     */
    async previsualizarResumenCsv(payload: {
        filasTejeduria: number;
        filasConTiempoValido: number;
        grupos: Array<{
            a: string; // ARTICULO del CSV
            m: number; // MAQUINA (1..190)
            med: number; // mediana tiempo TEJ
            std: number | null; // mediana TIEMPO teórico
            min: number;
            max: number;
            n: number; // muestras (turnos)
            ef: number | null; // eficiencia promedio %
            da: boolean; // alimentación doble
            tri: boolean; // tricolor
        }>;
    }) {
        const grupos = payload?.grupos || [];
        if (grupos.length === 0) {
            throw new BadRequestException('No se recibieron registros válidos de Tejeduría desde el CSV.');
        }

        // 1. Cargar mapa de las 190 máquinas de Der Will (Rocotex no se toca)
        const derWillMachines: Array<{
            number: number;
            machineTypeId: string;
            machineTypeName: string;
        }> = await this.dataSource.query(`
            SELECT
                m.number::int AS number,
                mt.id AS "machineTypeId",
                mt.name AS "machineTypeName"
            FROM machines m
            JOIN plants p ON p.id = m."plantId"
            JOIN machine_types mt ON mt.id = m."typeId"
            WHERE mt.category = 'TEJEDURIA'
              AND LOWER(p.name) LIKE '%der will%'
              AND mt.marca IS NOT NULL
        `);

        const machineToType = new Map<number, { id: string; name: string }>();
        for (const m of derWillMachines) {
            machineToType.set(m.number, { id: m.machineTypeId, name: m.machineTypeName });
        }

        // 2. Cargar artículos TEJIDO activos y armar índices de matcheo
        const articulosTejido: Array<{
            id: string;
            codigo: string;
            descripcion: string;
            codigoSusi: string | null;
            modelo: string | null;
            talle: string | null;
            variante: string | null;
        }> = await this.dataSource.query(`
            SELECT id, codigo, descripcion, "codigoSusi", modelo, talle, variante
            FROM articulos
            WHERE activo = true AND etapa = 'TEJIDO'
        `);

        const bySusiNorm = new Map<string, typeof articulosTejido>();
        const bySusiCompact = new Map<string, typeof articulosTejido>();
        const byModeloTalle = new Map<string, typeof articulosTejido>();

        const pushMap = (
            map: Map<string, typeof articulosTejido>,
            key: string,
            art: (typeof articulosTejido)[0],
        ) => {
            if (!key) return;
            const list = map.get(key) || [];
            if (!list.some((x) => x.id === art.id)) list.push(art);
            map.set(key, list);
        };

        for (const art of articulosTejido) {
            if (art.codigoSusi) {
                pushMap(bySusiNorm, normalizeCodeKey(art.codigoSusi), art);
                pushMap(bySusiCompact, normalizeCompactKey(art.codigoSusi), art);
            }
            const mod = (art.modelo || '').trim();
            const tal = (art.talle || '').trim();
            if (mod && tal) {
                pushMap(byModeloTalle, normalizeCodeKey(`${mod} ${tal}`), art);
                pushMap(byModeloTalle, normalizeCompactKey(`${mod}${tal}`), art);
            }
            const parts = art.codigo.split('_').filter(Boolean);
            if (parts.length >= 2) {
                pushMap(byModeloTalle, normalizeCodeKey(`${parts[0]} ${parts[1]}`), art);
                pushMap(byModeloTalle, normalizeCompactKey(`${parts[0]}${parts[1]}`), art);
            }
        }

        // 3. Cargar asignaciones actuales en articulo_machine_types
        const amtRows: Array<{
            articuloId: string;
            machineTypeId: string;
            cycleTimeSeconds: string | null;
            status: string;
            timeSource: string;
        }> = await this.dataSource.query(`
            SELECT "articuloId", "machineTypeId", "cycleTimeSeconds", status, "timeSource"
            FROM articulo_machine_types
        `);

        const currentAmtMap = new Map<string, { seg: number | null; status: string; source: string }>();
        for (const r of amtRows) {
            currentAmtMap.set(`${r.articuloId}__${r.machineTypeId}`, {
                seg: r.cycleTimeSeconds !== null ? Number(r.cycleTimeSeconds) : null,
                status: r.status,
                source: r.timeSource,
            });
        }

        // 4. Re-agrupar por (articuloId, machineTypeId) ponderando por cantidad de muestras (n)
        type Bucket = {
            articulo: (typeof articulosTejido)[0];
            machineTypeId: string;
            machineTypeName: string;
            weightedTejSum: number;
            totalMuestras: number;
            weightedStdSum: number;
            stdMuestras: number;
            weightedEfSum: number;
            efMuestras: number;
            minSeg: number;
            maxSeg: number;
            alimDoble: boolean;
            tricolor: boolean;
            maquinas: Set<number>;
        };

        const buckets = new Map<string, Bucket>();
        const susiSugerenciasMap = new Map<
            string,
            { articulo: (typeof articulosTejido)[0]; codigoSusi: string; count: number }
        >();
        const unmatchedCounts = new Map<
            string,
            { count: number; tiposMaq: Set<string>; weightedSum: number }
        >();
        const matchedArticlesSet = new Set<string>();

        for (const g of grupos) {
            const artRaw = (g.a || '').trim();
            if (!artRaw) continue;
            const mtInfo = machineToType.get(Number(g.m));
            if (!mtInfo) continue;

            const n = Math.max(1, Number(g.n) || 1);
            const med = Number(g.med);
            if (!Number.isFinite(med) || med <= 10 || med > 1200) continue;

            const normKey = normalizeCodeKey(artRaw);
            const compactKey = normalizeCompactKey(artRaw);

            let matchedList = bySusiNorm.get(normKey) || bySusiCompact.get(compactKey);
            let matchedByFallback = false;

            if (!matchedList || matchedList.length === 0) {
                matchedList = byModeloTalle.get(normKey) || byModeloTalle.get(compactKey);
                matchedByFallback = true;
            }

            if (!matchedList || matchedList.length === 0) {
                const u = unmatchedCounts.get(artRaw) || {
                    count: 0,
                    tiposMaq: new Set<string>(),
                    weightedSum: 0,
                };
                u.count += n;
                u.weightedSum += med * n;
                u.tiposMaq.add(mtInfo.name);
                unmatchedCounts.set(artRaw, u);
                continue;
            }

            for (const art of matchedList) {
                matchedArticlesSet.add(art.id);

                if (matchedByFallback && (!art.codigoSusi || !art.codigoSusi.trim())) {
                    const prev = susiSugerenciasMap.get(art.id);
                    if (!prev) {
                        susiSugerenciasMap.set(art.id, { articulo: art, codigoSusi: artRaw, count: n });
                    } else {
                        prev.count += n;
                    }
                }

                const bKey = `${art.id}__${mtInfo.id}`;
                let bucket = buckets.get(bKey);
                if (!bucket) {
                    bucket = {
                        articulo: art,
                        machineTypeId: mtInfo.id,
                        machineTypeName: mtInfo.name,
                        weightedTejSum: 0,
                        totalMuestras: 0,
                        weightedStdSum: 0,
                        stdMuestras: 0,
                        weightedEfSum: 0,
                        efMuestras: 0,
                        minSeg: g.min ?? med,
                        maxSeg: g.max ?? med,
                        alimDoble: false,
                        tricolor: false,
                        maquinas: new Set<number>(),
                    };
                    buckets.set(bKey, bucket);
                }

                bucket.weightedTejSum += med * n;
                bucket.totalMuestras += n;
                if (g.std !== null && Number.isFinite(Number(g.std))) {
                    bucket.weightedStdSum += Number(g.std) * n;
                    bucket.stdMuestras += n;
                }
                if (g.ef !== null && Number.isFinite(Number(g.ef))) {
                    bucket.weightedEfSum += Number(g.ef) * n;
                    bucket.efMuestras += n;
                }
                if (g.min < bucket.minSeg) bucket.minSeg = g.min;
                if (g.max > bucket.maxSeg) bucket.maxSeg = g.max;
                if (g.da) bucket.alimDoble = true;
                if (g.tri) bucket.tricolor = true;
                bucket.maquinas.add(Number(g.m));
            }
        }

        const propuestasTiempos: CsvPropuestaTiempo[] = [];
        let sumActual = 0;
        let countActual = 0;
        let sumNuevo = 0;

        for (const [bKey, b] of buckets.entries()) {
            const nuevoSeg = Math.round((b.weightedTejSum / b.totalMuestras) * 10) / 10;
            const tiempoTeoricoCsv =
                b.stdMuestras > 0 ? Math.round((b.weightedStdSum / b.stdMuestras) * 10) / 10 : null;
            const eficienciaProm =
                b.efMuestras > 0 ? Math.round((b.weightedEfSum / b.efMuestras) * 10) / 10 : null;

            const current = currentAmtMap.get(bKey);
            const actualSeg = current?.seg ?? null;
            const deltaPct =
                actualSeg && actualSeg > 0
                    ? Math.round(((nuevoSeg - actualSeg) / actualSeg) * 1000) / 10
                    : null;

            if (actualSeg && actualSeg > 0) {
                sumActual += actualSeg;
                countActual++;
            }
            sumNuevo += nuevoSeg;

            propuestasTiempos.push({
                articuloId: b.articulo.id,
                codigo: b.articulo.codigo,
                descripcion: b.articulo.descripcion,
                codigoSusi: b.articulo.codigoSusi,
                machineTypeId: b.machineTypeId,
                machineTypeName: b.machineTypeName,
                actualSeg,
                actualStatus: current?.status ?? null,
                actualSource: current?.source ?? null,
                nuevoSeg,
                tiempoTeoricoCsv,
                minSeg: b.minSeg,
                maxSeg: b.maxSeg,
                muestras: b.totalMuestras,
                eficienciaProm,
                alimentacionDoble: b.alimDoble,
                tricolor: b.tricolor,
                deltaPct,
                esNuevoRegistro: !current,
                maquinasEjemplo: Array.from(b.maquinas).sort((a, c) => a - c).slice(0, 6),
            });
        }

        propuestasTiempos.sort((a, b) => b.muestras - a.muestras);

        const propuestasSusi: CsvPropuestaSusi[] = Array.from(susiSugerenciasMap.values())
            .map((s) => ({
                articuloId: s.articulo.id,
                codigo: s.articulo.codigo,
                descripcion: s.articulo.descripcion,
                codigoSusiSugerido: s.codigoSusi,
                filasEnCsv: s.count,
            }))
            .sort((a, b) => b.filasEnCsv - a.filasEnCsv);

        const noMatcheadosTop = Array.from(unmatchedCounts.entries())
            .map(([codigoCsv, info]) => ({
                codigoCsv,
                filasEnCsv: info.count,
                tiempoMedianaSeg: Math.round((info.weightedSum / info.count) * 10) / 10,
                subtiposMaquina: Array.from(info.tiposMaq).slice(0, 3),
            }))
            .sort((a, b) => b.filasEnCsv - a.filasEnCsv)
            .slice(0, 60);

        return {
            resumen: {
                filasTejeduria: Number(payload.filasTejeduria) || 0,
                filasConTiempoValido: Number(payload.filasConTiempoValido) || 0,
                paresDetectados: propuestasTiempos.length,
                articulosMatcheados: matchedArticlesSet.size,
                codigosCsvSinMatch: unmatchedCounts.size,
                susiNuevosSugeridos: propuestasSusi.length,
                promedioActualSeg: countActual > 0 ? Math.round((sumActual / countActual) * 10) / 10 : null,
                promedioRealCsvSeg:
                    propuestasTiempos.length > 0
                        ? Math.round((sumNuevo / propuestasTiempos.length) * 10) / 10
                        : null,
            },
            propuestasTiempos,
            propuestasSusi,
            noMatcheadosTop,
        };
    }

    /**
     * Aplica en la BD los tiempos calibrados (articulo_machine_types) y opcionalmente los códigos Susi.
     */
    async aplicarCalibracionCsv(payload: {
        tiempos: Array<{
            articuloId: string;
            machineTypeId: string;
            cycleTimeSeconds: number;
            preferida?: boolean;
        }>;
        susiMatches?: Array<{ articuloId: string; codigoSusi: string }>;
    }) {
        const tiempos = payload?.tiempos || [];
        const susiMatches = payload?.susiMatches || [];

        if (tiempos.length === 0 && susiMatches.length === 0) {
            throw new BadRequestException('No hay cambios seleccionados para aplicar.');
        }

        let tiemposProcesados = 0;
        let susiActualizados = 0;

        await this.dataSource.transaction(async (manager) => {
            for (const t of tiempos) {
                const seg = Number(t.cycleTimeSeconds);
                if (!t.articuloId || !t.machineTypeId || !Number.isFinite(seg) || seg <= 0) continue;

                await manager.query(
                    `
                    INSERT INTO articulo_machine_types ("articuloId", "machineTypeId", "cycleTimeSeconds", "timeSource", status, preferida)
                    VALUES ($1, $2, $3, 'CONTROL_GESTION', 'CONFIRMADO', $4)
                    ON CONFLICT ("articuloId", "machineTypeId")
                    DO UPDATE SET
                        "cycleTimeSeconds" = EXCLUDED."cycleTimeSeconds",
                        "timeSource" = 'CONTROL_GESTION',
                        status = 'CONFIRMADO'
                `,
                    [t.articuloId, t.machineTypeId, Math.round(seg * 10) / 10, Boolean(t.preferida)],
                );
                tiemposProcesados++;
            }

            for (const s of susiMatches) {
                const cod = (s.codigoSusi || '').trim();
                if (!s.articuloId || !cod) continue;
                await manager.query(
                    `UPDATE articulos SET "codigoSusi" = $1 WHERE id = $2 AND ("codigoSusi" IS NULL OR TRIM("codigoSusi") = '')`,
                    [cod, s.articuloId],
                );
                susiActualizados++;
            }
        });

        return {
            tiemposProcesados,
            susiActualizados,
        };
    }
}
