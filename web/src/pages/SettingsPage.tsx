import { useCallback, useEffect, useRef, useState } from 'react';
import type { Setting } from '../../../settings/settings.ts';
import { request } from '../api.ts';
import { EmptyState } from '../components/EmptyState.tsx';
import type { ToastTone } from '../components/Toast.tsx';
import { formatDateTime } from '../model.ts';

function groupSettings(list: Setting[]): { source: string; items: Setting[] }[] {
  const bySource = new Map<string, Setting[]>();
  for (const item of list) {
    const items = bySource.get(item.source);
    if (items) items.push(item);
    else bySource.set(item.source, [item]);
  }
  const groups = [...bySource.entries()].map(([source, items]) => ({ source, items }));
  const nornIndex = groups.findIndex((g) => g.source === 'norn');
  if (nornIndex > 0) {
    const [norn] = groups.splice(nornIndex, 1);
    groups.unshift(norn);
  }
  return groups;
}

export function SettingsPage({ toast }: { toast: (text: string, tone?: ToastTone) => void }) {
  const [settings, setSettings] = useState<Setting[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savingKeys, setSavingKeys] = useState<Set<string>>(() => new Set());
  const mounted = useRef(true);
  const loaded = useRef(false);
  // Shared monotonic sequence so a GET started before a POST never overwrites that setting's newer value.
  const seq = useRef(0);
  const latestLoad = useRef(0);
  const keyEpoch = useRef(new Map<string, number>());
  const inFlightKeys = useRef(new Set<string>());

  const load = useCallback(async (isRetry = false) => {
    if (isRetry) setLoadError(null);
    const ticket = (seq.current += 1);
    try {
      const { settings: next } = await request<{ settings: Setting[] }>('/settings');
      if (!mounted.current || ticket < latestLoad.current) return;
      latestLoad.current = ticket;
      loaded.current = true;
      setLoadError(null);
      setSettings((prev) => {
        if (!prev) return next;
        const prevByKey = new Map(prev.map((item) => [item.key, item]));
        return next.map((item) => {
          const keepLocal = inFlightKeys.current.has(item.key) || (keyEpoch.current.get(item.key) ?? 0) > ticket;
          return keepLocal ? (prevByKey.get(item.key) ?? item) : item;
        });
      });
    } catch (e) {
      if (!mounted.current || ticket < latestLoad.current) return;
      if (!loaded.current) setLoadError(e.message);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    function onVisibilityChange() {
      if (document.visibilityState === 'visible') void load();
    }
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      mounted.current = false;
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [load]);

  async function choose(setting: Setting, value: string) {
    if (value === setting.value || inFlightKeys.current.has(setting.key)) return;
    keyEpoch.current.set(setting.key, (seq.current += 1));
    inFlightKeys.current.add(setting.key);
    setSavingKeys(new Set(inFlightKeys.current));
    try {
      const { setting: updated } = await request<{ setting: Setting }>('/settings/set', {
        key: setting.key,
        value,
      });
      if (!mounted.current) return;
      keyEpoch.current.set(setting.key, (seq.current += 1));
      setSettings((prev) => (prev ? prev.map((item) => (item.key === updated.key ? updated : item)) : prev));
      const label = updated.values.find((choice) => choice.value === updated.value)?.label ?? updated.value;
      toast(`${updated.name}：已改为「${label}」`, 'info');
    } catch (e) {
      if (!mounted.current) return;
      toast(e.message, 'error');
    } finally {
      inFlightKeys.current.delete(setting.key);
      if (mounted.current) setSavingKeys(new Set(inFlightKeys.current));
    }
  }

  return (
    <section className="page settings-page">
      <p className="settings-intro">改动立即生效，不用重启。也可以在和机器人的单聊里说一声，由 Agent 来改。</p>
      {settings === null && !loadError && (
        <div className="settings-state">
          <span className="spinner" aria-hidden="true" />
          <span>正在读取设置…</span>
        </div>
      )}
      {settings === null && loadError && (
        <div className="settings-state settings-state--error" role="alert">
          <p>{loadError}</p>
          <button type="button" className="secondary" onClick={() => void load(true)}>
            重试
          </button>
        </div>
      )}
      {settings !== null && settings.length === 0 && <EmptyState icon="settings" title="暂无设置" />}
      {settings !== null &&
        settings.length > 0 &&
        groupSettings(settings).map(({ source, items }) => (
          <section key={source} className="settings-group">
            <h2 className="settings-group-title">{source}</h2>
            <div className="card settings-list">
              {items.map((setting) => {
                const saving = savingKeys.has(setting.key);
                return (
                  <div key={setting.key} className="setting-row">
                    <div className="setting-info">
                      <div className="setting-name" title={setting.key}>
                        {setting.name}
                      </div>
                      <p className="setting-about">{setting.about}</p>
                      <p className="setting-meta">
                        {setting.changed
                          ? `${formatDateTime(setting.changed.at)} 由${setting.changed.by}改过`
                          : '默认值'}
                      </p>
                    </div>
                    <div className="segmented setting-values" role="group" aria-label={setting.name}>
                      {setting.values.map((choice) => {
                        const active = setting.value === choice.value;
                        const activeClass = active
                          ? choice.value === 'off'
                            ? ' active setting-choice--off'
                            : ' active setting-choice--on'
                          : '';
                        return (
                          <button
                            key={choice.value}
                            type="button"
                            className={`segmented-button${activeClass}`}
                            aria-pressed={active}
                            disabled={saving}
                            onClick={() => void choose(setting, choice.value)}
                          >
                            {choice.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ))}
    </section>
  );
}
