import { useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, RefObject } from 'react';
import { CheckCircle2, Loader2, Sparkles, Wifi, X, XCircle } from 'lucide-react';
import { testProviderConnection } from './api';
import type { ConnectivityResult, Provider, ProviderInput } from './api';
import { detectPresetByUrl, PROVIDER_PRESETS, uniqueProviderName } from './presets';
import type { ProviderPreset } from './presets';

export interface Editor {
  id: string;
  provider?: Provider;
  preset?: ProviderPreset;
}

interface DrawerProps {
  editor: Editor | null;
  existingNames: string[];
  dialogRef: RefObject<HTMLDialogElement | null>;
  busy: boolean;
  saving: boolean;
  error: string;
  onDirty: () => void;
  onError: (message: string) => void;
  onClose: () => void;
  onSave: (provider: ProviderInput, applyAllRoles: boolean) => void;
}

function ProviderFields({
  editor,
  existingNames,
  busy,
  saving,
  error,
  onDirty,
  onError,
  onClose,
  onSave,
}: Omit<DrawerProps, 'dialogRef'>) {
  const provider = editor?.provider;
  const initialPreset = editor?.preset ?? (provider ? detectPresetByUrl(provider.baseUrl) : undefined);
  const pricing = provider?.pricing;
  const pricingEdited = useRef(false);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const formRef = useRef<HTMLFormElement>(null);

  const [name, setName] = useState(
    provider?.name ?? (editor?.preset ? uniqueProviderName(editor.preset.defaultName, existingNames) : ''),
  );
  const [baseUrl, setBaseUrl] = useState(provider?.baseUrl ?? editor?.preset?.baseUrl ?? '');
  const [model, setModel] = useState(provider?.model ?? editor?.preset?.defaultModel ?? '');
  const [jsonMode, setJsonMode] = useState(String(provider ? provider.jsonMode !== false : (editor?.preset?.jsonMode ?? true)));
  const [thinking, setThinking] = useState(provider?.thinking ?? editor?.preset?.thinking ?? '');
  const [activePresetId, setActivePresetId] = useState<string>(initialPreset?.id ?? '');
  const [applyAll, setApplyAll] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectivityResult | null>(null);

  const activePreset = PROVIDER_PRESETS.find(p => p.id === activePresetId) ?? detectPresetByUrl(baseUrl);

  useLayoutEffect(() => {
    if (error) errorRef.current?.scrollIntoView({ block: 'nearest' });
  }, [error]);

  function applyPreset(preset: ProviderPreset) {
    setActivePresetId(preset.id);
    if (!provider) {
      setName(uniqueProviderName(preset.defaultName, existingNames));
    }
    setBaseUrl(preset.baseUrl);
    setModel(preset.defaultModel);
    setJsonMode(String(preset.jsonMode));
    setThinking(preset.thinking);
    setTestResult(null);
    onDirty();
    if (!preset.local) {
      setTimeout(() => formRef.current?.querySelector<HTMLInputElement>('#provider-key')?.focus(), 20);
    }
  }

  async function handleTestConnection() {
    if (!formRef.current || testing || busy) return;
    const fields = new FormData(formRef.current);
    const key = String(fields.get('apiKey') ?? '');
    const clearKey = fields.has('clearKey');
    if (!baseUrl.trim() || !model.trim()) {
      setTestResult({ ok: false, error: '请先填写 API 基础地址与模型名称。' });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await testProviderConnection({
        providerId: provider?.id,
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        apiKey: key || undefined,
        clearKey,
        jsonMode: jsonMode === 'true',
        thinking,
      });
      setTestResult(res);
    } finally {
      setTesting(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor || busy) return;
    const fields = new FormData(event.currentTarget);
    const key = String(fields.get('apiKey') ?? '');
    const input: ProviderInput = {
      id: editor.id,
      name: String(fields.get('name') ?? ''),
      baseUrl: String(fields.get('baseUrl') ?? ''),
      model: String(fields.get('model') ?? ''),
      jsonMode: fields.get('jsonMode') === 'true',
      thinking: String(fields.get('thinking') ?? ''),
    };
    if (key) input.apiKey = key;
    if (fields.has('clearKey')) input.clearKey = true;
    if (pricingEdited.current) {
      const currency = String(fields.get('currency') ?? '').trim().toUpperCase();
      const inputPrice = String(fields.get('inputPerMillion') ?? '');
      const outputPrice = String(fields.get('outputPerMillion') ?? '');
      if (!currency && !inputPrice && !outputPrice) {
        input.pricing = null;
      } else if (!currency || !inputPrice || !outputPrice) {
        onError('请同时填写货币及两项单价，或全部清空。');
        errorRef.current?.scrollIntoView({ block: 'nearest' });
        return;
      } else {
        input.pricing = { currency, inputPerMillion: Number(inputPrice), outputPerMillion: Number(outputPrice) };
      }
    }
    onSave(input, applyAll);
  }

  return (
    <form ref={formRef} id="provider-form" onSubmit={submit} onInput={onDirty}>
      <header className="settings-drawer-heading">
        <div>
          <h2 id="provider-dialog-heading">{provider ? '编辑 API 服务' : '添加 API 服务'}</h2>
          <p>选择主流大模型预设或填写任意 OpenAI 兼容接口，填入 API 密钥即可开用</p>
        </div>
        <button type="button" className="settings-close" data-close-provider="" aria-label="关闭服务编辑" disabled={busy} onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <div className="settings-drawer-content">
        <p ref={errorRef} id="provider-error" className="settings-message settings-error" role="alert" hidden={!error}>{error}</p>

        {!provider && (
          <div className="settings-preset-bar" aria-label="主流大模型预设">
            <span className="settings-preset-label"><Sparkles size={12} /> 快捷预设</span>
            <div className="settings-preset-chips">
              {PROVIDER_PRESETS.map(preset => (
                <button
                  key={preset.id}
                  type="button"
                  data-preset-chip={preset.id}
                  className={`settings-preset-chip${activePresetId === preset.id ? ' is-active' : ''}`}
                  disabled={busy}
                  onClick={() => applyPreset(preset)}
                >
                  {preset.vendor}
                </button>
              ))}
            </div>
          </div>
        )}

        <fieldset id="provider-fields" className="settings-fields" disabled={busy}>
          <legend className="settings-visually-hidden">服务配置</legend>
          <div className="settings-field">
            <label htmlFor="provider-name">服务名称</label>
            <input
              id="provider-name"
              name="name"
              value={name}
              onChange={e => setName(e.currentTarget.value)}
              maxLength={80}
              autoComplete="off"
              placeholder="例如：OpenAI GPT / DeepSeek / 团队主模型"
              required
            />
          </div>
          <div className="settings-field">
            <label htmlFor="provider-url">API 基础地址</label>
            <input
              id="provider-url"
              name="baseUrl"
              type="url"
              value={baseUrl}
              onChange={e => setBaseUrl(e.currentTarget.value)}
              maxLength={2000}
              autoComplete="off"
              spellCheck={false}
              placeholder="https://api.openai.com/v1"
              aria-describedby="provider-url-note"
              required
            />
            <small id="provider-url-note">
              {activePreset ? activePreset.hint : '填写服务的基础地址，留出 /chat/completions 路径由工作台自动补齐。'}
            </small>
          </div>
          <div className="settings-credentials">
            <div className="settings-field">
              <label htmlFor="provider-model">模型名称</label>
              <input
                id="provider-model"
                name="model"
                value={model}
                onChange={e => setModel(e.currentTarget.value)}
                maxLength={200}
                autoComplete="off"
                spellCheck={false}
                placeholder="例如：gpt-4.1 / gemini-2.5-pro / deepseek-chat"
                required
              />
              {activePreset && activePreset.models.length > 0 && (
                <div className="settings-model-chips" aria-label="推荐模型">
                  {activePreset.models.map(m => (
                    <button
                      key={m}
                      type="button"
                      className={`settings-model-chip${model === m ? ' is-active' : ''}`}
                      onClick={() => { setModel(m); onDirty(); }}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="settings-field">
              <label htmlFor="provider-key">API 密钥</label>
              <input
                id="provider-key"
                name="apiKey"
                type="password"
                maxLength={4096}
                autoComplete="new-password"
                spellCheck={false}
                placeholder={provider?.hasKey ? '已设置，留空保留' : (activePreset?.keyPlaceholder || '本机服务可留空')}
                aria-describedby="provider-key-note"
              />
              <small id="provider-key-note">
                {provider?.hasKey ? '留空保留已有密钥，填写新密钥可替换。' : '密钥采用 AES-256-GCM 加密保存在本机，永不回传前端。'}
              </small>
              {provider?.hasKey && <label id="provider-clear-label" className="settings-checkbox" htmlFor="provider-clear">
                <input id="provider-clear" name="clearKey" type="checkbox" />清除已有密钥
              </label>}
            </div>
          </div>

          <label className="settings-apply-all" htmlFor="provider-apply-all">
            <input
              id="provider-apply-all"
              type="checkbox"
              checked={applyAll}
              onChange={e => setApplyAll(e.currentTarget.checked)}
            />
            <span>保存后同时分配给全部 Agent 角色（填完 Key 一步开用）</span>
          </label>

          {testResult && (
            <div className={`settings-test-result ${testResult.ok ? 'is-ok' : 'is-fail'}`} role="status">
              {testResult.ok ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
              <span>
                {testResult.ok
                  ? `连通成功（${testResult.model} · ${testResult.latencyMs ?? 0}ms）：${testResult.replyPreview}`
                  : `连通失败：${testResult.error}`}
              </span>
            </div>
          )}

          <details className="settings-advanced">
            <summary>接口参数</summary>
            <div className="settings-field">
              <label htmlFor="provider-json">JSON 输出</label>
              <select id="provider-json" name="jsonMode" value={jsonMode} onChange={e => setJsonMode(e.currentTarget.value)}>
                <option value="true">发送 JSON 模式参数</option>
                <option value="false">不发送 JSON 模式参数</option>
              </select>
            </div>
            <div className="settings-field">
              <label htmlFor="provider-thinking">思考参数</label>
              <select id="provider-thinking" name="thinking" value={thinking} onChange={e => setThinking(e.currentTarget.value)}>
                <option value="">不发送</option>
                <option value="disabled">disabled</option>
                <option value="enabled">enabled</option>
              </select>
            </div>
          </details>
          <details id="provider-pricing" className="settings-advanced" open={Boolean(pricing)} onInput={() => { pricingEdited.current = true; }}>
            <summary>模型单价</summary>
            <p id="provider-pricing-note">更换模型或地址后请重新填写。留空表示未知，实际账单由服务方结算。</p>
            <div className="settings-field">
              <label htmlFor="provider-currency">货币代码</label>
              <input id="provider-currency" name="currency" maxLength={3} autoComplete="off" placeholder="CNY" defaultValue={pricing?.currency} aria-describedby="provider-pricing-note" />
            </div>
            <div className="settings-price-fields">
              <div className="settings-field">
                <label htmlFor="provider-input-price">每百万输入 token 单价</label>
                <input id="provider-input-price" name="inputPerMillion" type="number" defaultValue={pricing?.inputPerMillion} min="0" max="1000000" step="any" />
              </div>
              <div className="settings-field">
                <label htmlFor="provider-output-price">每百万输出 token 单价</label>
                <input id="provider-output-price" name="outputPerMillion" type="number" defaultValue={pricing?.outputPerMillion} min="0" max="1000000" step="any" />
              </div>
            </div>
          </details>
        </fieldset>
      </div>
      <footer className="settings-drawer-footer">
        <button
          type="button"
          id="test-provider-connection"
          className="settings-button settings-test-btn"
          disabled={busy || testing}
          onClick={() => void handleTestConnection()}
        >
          {testing ? <><Loader2 size={14} className="st-spin" /> 测试中…</> : <><Wifi size={14} /> 测试连通</>}
        </button>
        <div className="settings-drawer-footer-right">
          <button type="button" className="settings-button" data-close-provider="" disabled={busy} onClick={onClose}>取消</button>
          <button id="save-provider" className="settings-button settings-primary" type="submit" disabled={busy}>{saving ? '正在保存…' : '保存并应用'}</button>
        </div>
      </footer>
    </form>
  );
}

export function ProviderDrawer({ dialogRef, ...props }: DrawerProps) {
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (props.editor && dialog && !dialog.open) {
      dialog.showModal();
      const targetSelector = props.editor.preset && !props.editor.preset.local ? '#provider-key' : '#provider-name';
      dialog.querySelector<HTMLInputElement>(targetSelector)?.focus();
    }
  }, [dialogRef, props.editor]);

  return (
    <dialog id="provider-dialog" className="settings-drawer" aria-labelledby="provider-dialog-heading" ref={dialogRef} onCancel={event => {
      event.preventDefault();
      if (!props.busy) props.onClose();
    }}>
      <ProviderFields key={`${props.editor?.id ?? 'closed'}-${props.editor?.preset?.id ?? ''}`} {...props} />
    </dialog>
  );
}
