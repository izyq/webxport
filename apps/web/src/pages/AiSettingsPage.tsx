import { useEffect, useState } from 'react'
import { apiRequest, formatTime, messageOf } from '../api'
import { Field, Notice, PageHeader, Spinner } from '../components/ui'
import type { AiPreset, AiSettings } from '../types'

type Provider = AiSettings['provider']

export function AiSettingsPage(): React.JSX.Element {
  const [settings, setSettings] = useState<AiSettings | null>(null)
  const [presets, setPresets] = useState<AiPreset[]>([])
  const [provider, setProvider] = useState<Provider>('deepseek')
  const [baseUrl, setBaseUrl] = useState('')
  const [model, setModel] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [presetId, setPresetId] = useState<Provider>('deepseek')
  const [busy, setBusy] = useState(false)
  const [testing, setTesting] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const load = async (): Promise<void> => {
      try {
        const response = await apiRequest<{ settings: AiSettings; presets: AiPreset[] }>(
          '/api/settings/ai',
          'GET',
          undefined,
        )
        setSettings(response.settings)
        setPresets(response.presets)
        setProvider(response.settings.provider)
        setBaseUrl(response.settings.baseUrl)
        setModel(response.settings.model)
        setPresetId(response.settings.provider)
      } catch (loadError) {
        setError(messageOf(loadError))
      }
    }
    void load()
  }, [])

  const applyPreset = (id: Provider): void => {
    setPresetId(id)
    setProvider(id)
    const preset = presets.find((item) => item.id === id)
    if (preset === undefined) return
    if (preset.baseUrl !== '') setBaseUrl(preset.baseUrl)
    if (preset.model !== '') setModel(preset.model)
  }

  const save = async (): Promise<AiSettings> => {
    const response = await apiRequest<{ settings: AiSettings }>(
      '/api/settings/ai',
      'PUT',
      {
        provider,
        baseUrl,
        model,
        ...(apiKey.trim() === '' ? {} : { apiKey: apiKey.trim() }),
      },
    )
    setSettings(response.settings)
    setApiKey('')
    return response.settings
  }

  const saveOnly = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await save()
      setNotice('AI 设置已保存')
    } catch (saveError) {
      setError(messageOf(saveError))
    } finally {
      setBusy(false)
    }
  }

  const testConnection = async (): Promise<void> => {
    setTesting(true)
    setError(null)
    setNotice(null)
    try {
      await save()
      const response = await apiRequest<{ message: string }>(
        '/api/settings/ai/test',
        'POST',
        {},
      )
      setNotice(`连接正常：${response.message}`)
    } catch (testError) {
      setError(messageOf(testError))
    } finally {
      setTesting(false)
    }
  }

  const clearKey = async (): Promise<void> => {
    if (!window.confirm('清除已保存的 API Key？')) return
    setBusy(true)
    setError(null)
    try {
      const response = await apiRequest<{ settings: AiSettings }>(
        '/api/settings/ai',
        'PUT',
        { provider, baseUrl, model, apiKey: '' },
      )
      setSettings(response.settings)
      setNotice('API Key 已清除')
    } catch (clearError) {
      setError(messageOf(clearError))
    } finally {
      setBusy(false)
    }
  }

  if (settings === null) {
    return (
      <div className="page">
        {error === null ? <Spinner /> : <Notice kind="error">{error}</Notice>}
      </div>
    )
  }

  return (
    <div className="page">
      <PageHeader
        title="AI 设置"
        subtitle="AI 只负责分析录制并生成工具草稿；服务端调用，Key 不会下发到浏览器。"
      />
      {notice === null ? null : <Notice kind="ok">{notice}</Notice>}
      {error === null ? null : <Notice kind="error">{error}</Notice>}
      <div className="stack" style={{ marginTop: 14 }}>
        <section className="panel">
          <div className="panel-head">
            <h2>模型服务</h2>
            <span className="small muted">
              {settings.updatedAt === null ? '尚未配置' : `更新于 ${formatTime(settings.updatedAt)}`}
            </span>
          </div>
          <div className="panel-body stack">
            <div className="form-row">
              <Field label="预设">
                <select
                  className="select"
                  value={presetId}
                  onChange={(event) => applyPreset(event.target.value as Provider)}
                >
                  {presets.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {preset.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="协议">
                <select
                  className="select"
                  value={provider}
                  onChange={(event) => setProvider(event.target.value as Provider)}
                >
                  <option value="deepseek">DeepSeek</option>
                  <option value="openai">OpenAI 兼容</option>
                  <option value="local">本地模型（OpenAI 兼容）</option>
                </select>
              </Field>
            </div>
            <div className="form-row">
              <Field label="服务地址" hint="OpenAI 兼容的 base URL，例如 http://127.0.0.1:11434/v1">
                <input
                  className="input input-mono"
                  value={baseUrl}
                  onChange={(event) => setBaseUrl(event.target.value)}
                  placeholder="https://api.deepseek.com"
                />
              </Field>
              <Field label="模型">
                <input
                  className="input input-mono"
                  value={model}
                  onChange={(event) => setModel(event.target.value)}
                  placeholder="deepseek-chat"
                />
              </Field>
            </div>
            <div className="form-row">
              <Field
                label="API Key"
                hint={
                  settings.hasKey
                    ? '已保存。留空表示不修改，输入新值会覆盖。'
                    : '本地模型通常可以留空。'
                }
              >
                <input
                  className="input input-mono"
                  type="password"
                  value={apiKey}
                  onChange={(event) => setApiKey(event.target.value)}
                  placeholder={settings.hasKey ? '已保存，不回显' : 'sk-...'}
                />
              </Field>
              <div className="row" style={{ alignItems: 'flex-end', paddingBottom: 2 }}>
                <button className="btn" type="button" onClick={() => void clearKey()} disabled={busy}>
                  清除 Key
                </button>
              </div>
            </div>
            <div className="row">
              <button className="btn" type="button" onClick={() => void saveOnly()} disabled={busy}>
                {busy ? '保存中…' : '保存'}
              </button>
              <button
                className="btn btn-primary"
                type="button"
                onClick={() => void testConnection()}
                disabled={testing || busy}
              >
                {testing ? '测试中…' : '保存并测试连接'}
              </button>
              <span className="small muted">
                本地模型：Ollama / vLLM / LM Studio 的 OpenAI 兼容端点即可，不需要 Key。
              </span>
            </div>
            {settings.hasKey ? (
              <Notice kind="info">
                发布工具前，模型只接收脱敏后的录制摘要；Authorization、Cookie 等凭证头只保留名字。
              </Notice>
            ) : null}
          </div>
        </section>
      </div>
    </div>
  )
}
