import { request } from '../api.ts';
import type { ConsoleApp } from '../model.ts';
import { FormDialog, useFields } from './FormDialog.tsx';

// Add or edit (app given) a Feishu app manually. An empty secret keeps the saved one for the same app.
export function AppDialog({ app, onClose, onSaved }: { app?: ConsoleApp; onClose: () => void; onSaved: () => void }) {
  const custom = app?.domain.startsWith('https://');
  const { values, field, set } = useFields({
    name: app?.name || '',
    appId: app?.appId || '',
    platform: custom ? 'custom' : app?.domain || 'feishu',
    address: custom ? app!.domain : '',
    appSecret: '',
    allowedUsers: app?.allowedUsers.join('\n') || '',
  });

  async function save() {
    try {
      const { platform, address, ...rest } = values;
      await request('/apps/save', {
        id: app?.id,
        ...rest,
        domain: platform === 'custom' ? address : platform,
        allowedUsers: values.allowedUsers.split(/[\s,]+/).filter(Boolean),
      });
      onSaved();
    } finally {
      set('appSecret', '');
    }
  }

  return (
    <FormDialog title="应用配置" submitLabel="保存应用" onSubmit={save} onClose={onClose}>
      <label>
        应用名称
        <input required placeholder="Claude 工作助手" {...field('name')} />
      </label>
      <div className="form-grid">
        <label>
          App ID
          <input className="mono" required placeholder="cli_…" {...field('appId')} />
        </label>
        <label>
          API 环境
          <select {...field('platform')}>
            <option value="feishu">飞书开放平台</option>
            <option value="lark">Lark 国际版</option>
            <option value="custom">自定义域名</option>
          </select>
        </label>
      </div>
      {values.platform === 'custom' && (
        <label>
          自定义域名地址
          <input className="mono" required type="url" placeholder="https://open.example.com" {...field('address')} />
        </label>
      )}
      <label>
        App Secret
        <input
          className="mono"
          type="password"
          autoComplete="new-password"
          placeholder="填写新密钥；编辑时留空保留"
          {...field('appSecret')}
        />
      </label>
      <label>
        允许操作的用户 open_id
        <textarea className="mono" rows={3} placeholder="ou_…，每行一个" {...field('allowedUsers')} />
      </label>
    </FormDialog>
  );
}
