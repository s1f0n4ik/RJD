import { useCallback, useEffect, useMemo, useState } from 'react';
import { listAllConfigurations, neuralApi } from '../../api/client';
import type { ConfigSummary } from '../../api/types';

// Журнал хранит только id класса (cid) и config_id. Смысл (имя, цвет, суперкласс)
// живёт в конфигурации — этот хук загружает классы/суперклассы конфигураций всех устройств
// и резолвит пару config_id + cid в человекочитаемое представление.

export interface ClassMeaning {
  name: string;
  color: string;
  superKey: string;
  superName: string;
  superColor: string;
}

export interface ClassOption {
  cid: number;
  name: string;
  color: string;
  superKey: string;
  superName: string;
  superColor: string;
}

const UNKNOWN: ClassMeaning = {
  name: '',
  color: '#6c717c',
  superKey: '',
  superName: '',
  superColor: '#6c717c',
};

export function useClassResolver(configId?: string) {
  // config_id -> (cid -> meaning)
  const [byConfig, setByConfig] = useState<Record<string, Map<number, ClassMeaning>>>({});
  const [configs, setConfigs] = useState<ConfigSummary[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const configurations = await listAllConfigurations();
        if (alive) setConfigs(configurations);
        const entries = await Promise.all(
          configurations.map(async (c) => {
            const [cls, sup] = await Promise.all([
              neuralApi.getClasses(c.id).catch(() => ({ classes: [] as any[] })),
              neuralApi.getSuperclasses(c.id).catch(() => ({ superclasses: [] as any[] })),
            ]);
            const supMap = new Map<string, { name: string; color: string }>();
            for (const s of sup.superclasses) supMap.set(s.key, { name: s.name, color: s.color });

            const map = new Map<number, ClassMeaning>();
            for (const k of cls.classes) {
              // cid матчим и по id (ключ записи классов), и по server_id — какой
              // из них численно совпал с cid из журнала, тот и берём.
              const cid = Number.isFinite(Number(k.id)) ? Number(k.id) : Number(k.server_id);
              const s = supMap.get(k.superclass);
              map.set(cid, {
                name: k.name,
                color: k.color,
                superKey: k.superclass,
                superName: s?.name ?? k.superclass,
                superColor: s?.color ?? k.color,
              });
            }
            return [c.id, map] as const;
          }),
        );
        if (alive) setByConfig(Object.fromEntries(entries));
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const resolve = useMemo(
    () =>
      (configId: string | null, cid: number): ClassMeaning => {
        if (!configId) return UNKNOWN;
        return byConfig[configId]?.get(cid) ?? UNKNOWN;
      },
    [byConfig],
  );

  // Плоский список классов для фильтра (дедуп по cid+имя), сгруппированный по
  // суперклассу вызывающим кодом. Выбрана конфигурация — только её классы.
  const optionsFor = useCallback(
    (cfg?: string): ClassOption[] => {
      const seen = new Set<string>();
      const out: ClassOption[] = [];
      const maps = cfg ? [byConfig[cfg] ?? new Map()] : Object.values(byConfig);
      for (const map of maps) {
        for (const [cid, m] of map) {
          const key = `${cid}:${m.name}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({ cid, ...m });
        }
      }
      out.sort((a, b) => a.superName.localeCompare(b.superName) || a.name.localeCompare(b.name));
      return out;
    },
    [byConfig],
  );
  const classOptions = useMemo(() => optionsFor(configId), [optionsFor, configId]);

  // Имя и цвет по cid для подписей на сервере; без конфигурации — по всем известным
  const legendFor = useCallback(
    (cfg?: string): Record<string, { name: string; color: string }> => {
      const out: Record<string, { name: string; color: string }> = {};
      for (const c of optionsFor(cfg)) out[c.cid] ??= { name: c.name, color: c.color };
      return out;
    },
    [optionsFor],
  );

  // Подпись и цвет суперкласса по ключу из любой конфигурации
  const superOf = useMemo(() => {
    const map = new Map<string, { name: string; color: string }>();
    for (const cfg of Object.values(byConfig)) {
      for (const m of cfg.values()) {
        if (m.superKey && !map.has(m.superKey)) map.set(m.superKey, { name: m.superName, color: m.superColor });
      }
    }
    return (key: string | null) => (key ? map.get(key) ?? { name: key, color: UNKNOWN.color } : null);
  }, [byConfig]);

  return { resolve, classOptions, optionsFor, legendFor, superOf, configs, loading };
}

export type ZoneColor = (configId: string | null, zoneId: number) => string;

// Цвет зоны по паре config_id + id зоны из каталога полной конфигурации; не нашёлся — нейтральный
export function useZoneColors(configs: ConfigSummary[]): ZoneColor {
  const [byConfig, setByConfig] = useState<Record<string, Map<number, string>>>({});

  useEffect(() => {
    let alive = true;
    Promise.all(
      configs.map((c) =>
        neuralApi
          .getConfiguration(c.id)
          .then((full) => [c.id, new Map((full.zones ?? []).map((z) => [z.id, z.color]))] as const)
          .catch(() => [c.id, new Map<number, string>()] as const),
      ),
    ).then((entries) => {
      if (alive) setByConfig(Object.fromEntries(entries));
    });
    return () => {
      alive = false;
    };
  }, [configs]);

  return useCallback(
    (configId: string | null, zoneId: number) => (configId && byConfig[configId]?.get(zoneId)) || UNKNOWN.color,
    [byConfig],
  );
}
