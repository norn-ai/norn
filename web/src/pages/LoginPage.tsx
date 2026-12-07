import { useState } from 'react';
import type { SubmitEvent } from 'react';
import { request } from '../api.ts';
import { Icon } from '../components/Icon.tsx';
import { Brand, Logo } from '../components/Logo.tsx';
import { ThemeToggle } from '../components/ThemeToggle.tsx';

// onLogin: called after the session cookie is set; refreshes state, which opens the console.
export function LoginPage({ onLogin }: { onLogin: () => Promise<void> }) {
  const [key, setKey] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    try {
      await request('/login', { key });
      setKey('');
      setError('');
      await onLogin();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="login">
      <div className="login-panel">
        <div className="login-head">
          <Brand />
          <ThemeToggle />
        </div>
        <div className="login-body">
          <h1>登录管理台</h1>
          <form id="login-form" onSubmit={submit}>
            <label htmlFor="key">访问密钥</label>
            <div className="input-icon">
              <Icon name="key" />
              <input
                id="key"
                type="password"
                autoComplete="current-password"
                required
                placeholder="粘贴访问密钥"
                value={key}
                onChange={(e) => setKey(e.target.value)}
              />
            </div>
            <button type="submit" className="primary" disabled={busy}>
              {busy ? '正在登录…' : '进入管理台'}
            </button>
            <p id="login-error" className="error" role="alert">
              {error}
            </p>
          </form>
        </div>
        <p className="login-foot">norn 0.1.0</p>
      </div>
      <div className="login-visual" aria-hidden="true">
        <div className="route">
          <div className="node">
            <span className="node-tag">
              <Icon name="feishu" />
              飞书 · 群聊
            </span>
            <p className="bubble">
              <b>@Claude</b> 帮我看看 bridge 目录最近的改动
            </p>
          </div>
          <div className="wire">
            <i />
          </div>
          <div className="node">
            <span className="node-tag">
              <Logo tiny />
              norn
            </span>
            <p className="mono">
              oc_5d1e… <span>→</span> machine-b / w1:p2
            </p>
          </div>
          <div className="wire">
            <i />
          </div>
          <div className="node focus">
            <span className="node-tag">
              <Icon name="terminal" />
              machine-b · w1:p2
            </span>
            <p className="mono agent-line">
              <span className="pulse" />
              claude<em>working</em>
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
