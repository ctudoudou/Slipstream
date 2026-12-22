import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  Col,
  Collapse,
  Form,
  Input,
  Modal,
  Popconfirm,
  Row,
  Select,
  Space,
  Statistic,
  Switch,
  Table,
  Tag,
  Typography,
  message,
} from 'antd';
import {
  ApiOutlined,
  CheckCircleOutlined,
  CloudServerOutlined,
  DeleteOutlined,
  DownloadOutlined,
  EditOutlined,
  LinkOutlined,
  PlusOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SaveOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { apiRequest, getSecret } from '../api';

const { Text } = Typography;

const TLS_MODE_OPTIONS = [
  { value: 'cloudflare', label: 'Cloudflare DNS-01 自动真实证书（推荐，全设备无警告）' },
  { value: 'internal', label: '本地内部 CA 自签证书（零配置，可下载根证书信任）' },
  { value: 'http', label: '仅 HTTP（80 端口，不启用 HTTPS）' },
];

const ROUTE_TLS_OPTIONS = [
  { value: 'inherit', label: '跟随全局设置' },
  { value: 'cloudflare', label: 'Cloudflare DNS-01 真实证书' },
  { value: 'internal', label: '本地内部 CA 自签' },
  { value: 'http', label: '仅 HTTP (80 端口直达，推荐用于 .local / .lan)' },
];

function isLocalOnlyDomain(dom) {
  const d = (dom || '').trim().toLowerCase().replace(/\.$/, '');
  return ['.local', '.lan', '.home.arpa', '.internal', '.localhost'].some((sfx) => d.endsWith(sfx));
}

export default function IngressPage({ active, onApplied, onLog, onUnauthorized }) {
  const [loading, setLoading] = useState(false);
  const [savingCfg, setSavingCfg] = useState(false);
  const [applying, setApplying] = useState(false);
  const [testingId, setTestingId] = useState(null);

  const [cfg, setCfg] = useState({
    enabled: false,
    tls_mode: 'cloudflare',
    cf_api_token_set: false,
    acme_email: '',
    listen_ip: '',
  });
  const [cfTokenInput, setCfTokenInput] = useState('');
  const [routes, setRoutes] = useState([]);
  const [vmIp, setVmIp] = useState('');
  const [effectiveIp, setEffectiveIp] = useState('');
  const [adminPort, setAdminPort] = useState('8081');
  const [webuiPort, setWebuiPort] = useState('8080');
  const [mdnsDomains, setMdnsDomains] = useState([]);
  const [caddyStatus, setCaddyStatus] = useState({ status: 'unknown' });
  const [rootCaAvailable, setRootCaAvailable] = useState(false);
  const [caddyPreview, setCaddyPreview] = useState('');

  const [modalOpen, setModalOpen] = useState(false);
  const [editingRoute, setEditingRoute] = useState(null);
  const [submittingRoute, setSubmittingRoute] = useState(false);
  const [form] = Form.useForm();

  const loadIngress = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest('/api/ingress', { onUnauthorized });
      if (res.ok) {
        const d = res.data;
        setCfg(d.config || {});
        setRoutes(d.routes || []);
        setVmIp(d.vm_ip || '');
        setEffectiveIp(d.effective_ip || '');
        setAdminPort(d.admin_port || '8081');
        setWebuiPort(d.webui_port || '8080');
        setMdnsDomains(d.mdns_domains || []);
        setCaddyStatus(d.caddy_status || { status: 'unknown' });
        setRootCaAvailable(Boolean(d.root_ca_available));
        setCaddyPreview(d.caddyfile_preview || '');
      }
    } catch (_) {
      // handled
    } finally {
      setLoading(false);
    }
  }, [onUnauthorized]);

  useEffect(() => {
    if (active) loadIngress();
  }, [active, loadIngress]);

  const handleSaveConfig = async (override = {}) => {
    setSavingCfg(true);
    try {
      const payload = {
        enabled: override.enabled !== undefined ? override.enabled : cfg.enabled,
        tls_mode: override.tls_mode !== undefined ? override.tls_mode : cfg.tls_mode,
        acme_email: override.acme_email !== undefined ? override.acme_email : cfg.acme_email,
        listen_ip: override.listen_ip !== undefined ? override.listen_ip : cfg.listen_ip,
      };
      if (override.clear_cf_token) {
        payload.clear_cf_token = true;
      } else if (cfTokenInput.trim()) {
        payload.cf_api_token = cfTokenInput.trim();
      }
      const res = await apiRequest('/api/ingress/config', {
        method: 'PUT',
        body: payload,
        onUnauthorized,
      });
      if (res.ok) {
        message.success('反代全局配置已保存（点击「应用配置并重载」使其生效）');
        setCfTokenInput('');
        await loadIngress();
      } else {
        message.error(res.data?.error || '保存失败');
      }
    } catch (_) {
      // handled
    } finally {
      setSavingCfg(false);
    }
  };

  const handleApply = async () => {
    setApplying(true);
    try {
      // 若用户输入了新的 Token 尚未点保存，先自动保存一次
      if (cfTokenInput.trim()) {
        await apiRequest('/api/ingress/config', {
          method: 'PUT',
          body: {
            enabled: cfg.enabled,
            tls_mode: cfg.tls_mode,
            acme_email: cfg.acme_email,
            listen_ip: cfg.listen_ip,
            cf_api_token: cfTokenInput.trim(),
          },
          onUnauthorized,
        });
        setCfTokenInput('');
      }
      const res = await apiRequest('/api/ingress/apply', {
        method: 'POST',
        body: {},
        onUnauthorized,
      });
      const ok = res.ok && res.data?.ok;
      if (ok) {
        message.success('内网反代 Caddy 与 mihomo DNS 分流规则均已生效');
        if (onApplied) await onApplied();
        await loadIngress();
      } else {
        message.error('应用过程中存在异常，请查看执行日志');
      }
      if (onLog && res.data?.output) {
        onLog('应用内网反代 (Caddy + DNS Split-Horizon)', res.data.output, ok);
      }
    } catch (_) {
      // handled
    } finally {
      setApplying(false);
    }
  };

  const openAddModal = (preset = null) => {
    setEditingRoute(null);
    form.resetFields();
    form.setFieldsValue({
      domain: preset?.domain || '',
      upstream: preset?.upstream || '',
      tls_mode: preset?.tls_mode || 'inherit',
      insecure_skip_verify: false,
      enabled: true,
      note: preset?.note || '',
    });
    setModalOpen(true);
  };

  const openEditModal = (row) => {
    setEditingRoute(row);
    form.setFieldsValue({
      domain: row.domain,
      upstream: row.upstream,
      tls_mode: row.tls_mode || 'inherit',
      insecure_skip_verify: Boolean(row.insecure_skip_verify),
      enabled: Boolean(row.enabled),
      note: row.note || '',
    });
    setModalOpen(true);
  };

  const handleSubmitRoute = async () => {
    try {
      const values = await form.validateFields();
      setSubmittingRoute(true);
      const url = editingRoute ? `/api/ingress/routes/${editingRoute.id}` : '/api/ingress/routes';
      const method = editingRoute ? 'PUT' : 'POST';
      const res = await apiRequest(url, { method, body: values, onUnauthorized });
      if (res.ok) {
        message.success(editingRoute ? '已更新域名映射' : '已添加域名映射');
        setModalOpen(false);
        await loadIngress();
      } else {
        message.error(res.data?.error || '保存失败');
      }
    } catch (_) {
      // validation error
    } finally {
      setSubmittingRoute(false);
    }
  };

  const handleToggleRoute = async (row, checked) => {
    try {
      const res = await apiRequest(`/api/ingress/routes/${row.id}`, {
        method: 'PUT',
        body: { enabled: checked },
        onUnauthorized,
      });
      if (res.ok) {
        message.success(checked ? `已启用 ${row.domain}` : `已停用 ${row.domain}`);
        await loadIngress();
      }
    } catch (_) {
      // handled
    }
  };

  const handleDeleteRoute = async (row) => {
    try {
      const res = await apiRequest(`/api/ingress/routes/${row.id}`, {
        method: 'DELETE',
        onUnauthorized,
      });
      if (res.ok) {
        message.success(`已删除 ${row.domain}`);
        await loadIngress();
      }
    } catch (_) {
      // handled
    }
  };

  const handleTestUpstream = async (row) => {
    setTestingId(row.id);
    try {
      const res = await apiRequest('/api/ingress/test-upstream', {
        method: 'POST',
        body: { upstream: row.upstream },
        onUnauthorized,
      });
      if (res.ok && res.data?.ok) {
        message.success(`${row.upstream} 连通正常 (HTTP ${res.data.http_code}, ${res.data.elapsed_ms} ms)`);
      } else {
        message.error(`连接 ${row.upstream} 失败：${res.data?.error || '不可达'}`);
      }
    } catch (_) {
      // handled
    } finally {
      setTestingId(null);
    }
  };

  const handleViewCaddyLogs = async () => {
    try {
      const res = await apiRequest('/api/ingress/logs', { onUnauthorized });
      if (onLog) {
        onLog('slipstream-caddy 实时运行日志（含证书签发状态）', res.data?.output || '暂无日志', Boolean(res.ok && res.data?.ok));
      }
    } catch (_) {
      // handled
    }
  };

  const handleDownloadCa = async () => {
    try {
      const resp = await fetch('/api/ingress/root-ca', {
        headers: { Authorization: `Bearer ${getSecret()}` },
      });
      if (!resp.ok) {
        message.error('本地 CA 根证书尚未生成');
        return;
      }
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'slipstream-local-ca.crt';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (_) {
      message.error('下载根证书失败');
    }
  };

  const caddyRunning = caddyStatus?.status === 'running';
  const enabledRouteCount = routes.filter((r) => r.enabled).length;

  const columns = [
    {
      title: '启用',
      dataIndex: 'enabled',
      width: 72,
      render: (val, row) => (
        <Switch size="small" checked={val} onChange={(checked) => handleToggleRoute(row, checked)} />
      ),
    },
    {
      title: '内网直达域名',
      dataIndex: 'domain',
      render: (dom, row) => {
        let effMode = row.tls_mode === 'inherit' ? cfg.tls_mode : row.tls_mode;
        if (isLocalOnlyDomain(dom) && effMode === 'cloudflare') effMode = 'http';
        const proto = effMode === 'http' ? 'http' : 'https';
        return (
          <Space direction="vertical" size={0}>
            <Space size={6}>
              <a href={`${proto}://${dom}`} target="_blank" rel="noopener noreferrer">
                <Text strong>{`${proto}://${dom}`}</Text> <LinkOutlined style={{ fontSize: 11 }} />
              </a>
              {dom.endsWith('.local') && <Tag color="cyan" style={{ fontSize: 11 }}>mDNS + DNS</Tag>}
            </Space>
            {row.note ? (
              <Text type="secondary" style={{ fontSize: 12 }}>
                {row.note}
              </Text>
            ) : null}
          </Space>
        );
      },
    },
    {
      title: '内网转发目标 (Upstream)',
      dataIndex: 'upstream',
      render: (up, row) => (
        <Space size={6}>
          <Text code>{up}</Text>
          {row.insecure_skip_verify && <Tag color="orange">跳过上游 TLS 校验</Tag>}
        </Space>
      ),
    },
    {
      title: 'HTTPS 证书模式',
      dataIndex: 'tls_mode',
      width: 180,
      render: (mode, row) => {
        let eff = mode === 'inherit' ? cfg.tls_mode : mode;
        if (isLocalOnlyDomain(row.domain) && eff === 'cloudflare') eff = 'http';
        const suffix = mode === 'inherit' ? ' (全局)' : '';
        if (eff === 'cloudflare') {
          return cfg.cf_api_token_set ? (
            <Tag color="green">CF DNS-01 真实证书{suffix}</Tag>
          ) : (
            <Tag color="gold">CF 未填 Token → 自签{suffix}</Tag>
          );
        }
        if (eff === 'internal') return <Tag color="blue">本地内部 CA{suffix}</Tag>;
        return <Tag color="default">HTTP 80 端口{suffix}</Tag>;
      },
    },
    {
      title: '操作',
      key: 'actions',
      width: 210,
      render: (_, row) => (
        <Space size={4}>
          <Button
            size="small"
            icon={<ApiOutlined />}
            loading={testingId === row.id}
            onClick={() => handleTestUpstream(row)}
          >
            测通
          </Button>
          <Button size="small" icon={<EditOutlined />} onClick={() => openEditModal(row)}>
            编辑
          </Button>
          <Popconfirm
            title={`确定删除 ${row.domain}？`}
            onConfirm={() => handleDeleteRoute(row)}
            okText="删除"
            cancelText="取消"
          >
            <Button size="small" danger type="text" icon={<DeleteOutlined />} />
          </Popconfirm>
        </Space>
      ),
    },
  ];

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Row gutter={[16, 16]}>
        <Col xs={12} md={6}>
          <Card size="small" className="slipstream-card-soft">
            <Statistic
              title="Caddy 反代容器"
              value={caddyRunning ? '运行中' : '未启动'}
              prefix={<Badge status={caddyRunning ? 'processing' : 'default'} />}
              valueStyle={{ color: caddyRunning ? '#52c41a' : undefined, fontSize: 18 }}
            />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small" className="slipstream-card-soft">
            <Statistic
              title="内网解析入口 IP"
              value={effectiveIp || '未配置'}
              valueStyle={{ fontSize: 18 }}
            />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small" className="slipstream-card-soft">
            <Statistic title="已启用域名映射" value={enabledRouteCount} suffix={`/ ${routes.length}`} />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small" className="slipstream-card-soft">
            <Statistic
              title="Cloudflare Token"
              value={cfg.cf_api_token_set ? '已配置' : '未配置'}
              valueStyle={{ color: cfg.cf_api_token_set ? '#1677ff' : '#fa8c16', fontSize: 18 }}
            />
          </Card>
        </Col>
      </Row>

      <Alert
        type="info"
        showIcon
        icon={<CloudServerOutlined />}
        message="Cloudflare Tunnel 域名内网直达原理（Split-Horizon DNS + Caddy HTTPS 反代）"
        description={`局域网设备访问已添加域名（如 https://app.example.com/）时，Slipstream DNS 会自动绕过 Fake-IP 与代理，将其直接解析至本机 ${effectiveIp || 'VM IP'}，再由内置 Caddy 在 443 端口终止 HTTPS 并直连转发到内网服务（如 192.168.1.10:8080）。在外部网络（5G/公司）访问时仍走 Cloudflare Tunnel，完全互不干扰。`}
      />

      <Card
        className="slipstream-card-soft"
        title={
          <Space>
            <SafetyCertificateOutlined />
            <span>全局反代与 HTTPS 证书设置</span>
          </Space>
        }
        extra={
          <Space>
            {rootCaAvailable && (
              <Button size="small" icon={<DownloadOutlined />} onClick={handleDownloadCa}>
                下载本地 CA 根证书
              </Button>
            )}
            <Button size="small" onClick={handleViewCaddyLogs}>
              Caddy 日志
            </Button>
            <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={loadIngress}>
              刷新
            </Button>
            <Button
              type="primary"
              icon={<ThunderboltOutlined />}
              loading={applying}
              onClick={handleApply}
            >
              应用配置并重载 Caddy + DNS
            </Button>
          </Space>
        }
      >
        <Row gutter={[16, 16]} align="middle">
          <Col xs={24} md={6}>
            <Space>
              <Text strong>启用内网反代：</Text>
              <Switch
                checked={Boolean(cfg.enabled)}
                checkedChildren="已开启"
                unCheckedChildren="已关闭"
                onChange={(checked) => {
                  setCfg((prev) => ({ ...prev, enabled: checked }));
                  handleSaveConfig({ enabled: checked });
                }}
              />
            </Space>
          </Col>
          <Col xs={24} md={10}>
            <Space direction="vertical" size={4} style={{ width: '100%' }}>
              <Text type="secondary" style={{ fontSize: 12 }}>默认 HTTPS 证书模式</Text>
              <Select
                style={{ width: '100%' }}
                value={cfg.tls_mode || 'cloudflare'}
                options={TLS_MODE_OPTIONS}
                onChange={(val) => setCfg((prev) => ({ ...prev, tls_mode: val }))}
              />
            </Space>
          </Col>
          <Col xs={24} md={8}>
            <Space direction="vertical" size={4} style={{ width: '100%' }}>
              <Text type="secondary" style={{ fontSize: 12 }}>
                入口 IP 覆盖（留空自动使用本机 {vmIp || 'VM_STATIC_IP'}）
              </Text>
              <Input
                placeholder={vmIp || '例如 192.168.8.190'}
                value={cfg.listen_ip || ''}
                onChange={(e) => setCfg((prev) => ({ ...prev, listen_ip: e.target.value }))}
              />
            </Space>
          </Col>

          <Col xs={24} md={14}>
            <Space direction="vertical" size={4} style={{ width: '100%' }}>
              <Space>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  Cloudflare API Token（仅需 Zone → DNS → Edit 权限，用于自动签发真实 Let&apos;s Encrypt 证书）
                </Text>
                {cfg.cf_api_token_set && (
                  <Tag color="success" icon={<CheckCircleOutlined />}>已保存</Tag>
                )}
              </Space>
              <Space.Compact style={{ width: '100%' }}>
                <Input.Password
                  placeholder={cfg.cf_api_token_set ? '已配置 Token，如需更换请粘贴新值' : '粘贴 Cloudflare API Token（留空则自动降级为本地自签 CA）'}
                  value={cfTokenInput}
                  onChange={(e) => setCfTokenInput(e.target.value)}
                />
                {cfg.cf_api_token_set && (
                  <Popconfirm
                    title="确定清除已保存的 Cloudflare API Token？"
                    onConfirm={() => handleSaveConfig({ clear_cf_token: true })}
                  >
                    <Button danger>清除</Button>
                  </Popconfirm>
                )}
              </Space.Compact>
            </Space>
          </Col>

          <Col xs={24} md={6}>
            <Space direction="vertical" size={4} style={{ width: '100%' }}>
              <Text type="secondary" style={{ fontSize: 12 }}>ACME 证书通知邮箱（可选）</Text>
              <Input
                placeholder="you@example.com"
                value={cfg.acme_email || ''}
                onChange={(e) => setCfg((prev) => ({ ...prev, acme_email: e.target.value }))}
              />
            </Space>
          </Col>

          <Col xs={24} md={4} style={{ textAlign: 'right', paddingTop: 18 }}>
            <Button icon={<SaveOutlined />} loading={savingCfg} onClick={() => handleSaveConfig()}>
              保存全局设置
            </Button>
          </Col>
        </Row>
      </Card>

      <Card
        className="slipstream-card-soft"
        title={
          <Space wrap>
            <span>内网域名映射列表</span>
            {mdnsDomains.length > 0 && (
              <Tag color="cyan">内置 mDNS 广播中：{mdnsDomains.join(', ')}</Tag>
            )}
          </Space>
        }
        extra={
          <Space wrap>
            <Button
              size="small"
              onClick={() =>
                openAddModal({
                  domain: 'op.local',
                  upstream: `http://127.0.0.1:${adminPort}`,
                  tls_mode: 'http',
                  note: 'Slipstream 管理控制台（80 端口直达）',
                })
              }
            >
              + 控制台 op.local (80端口)
            </Button>
            <Button
              size="small"
              onClick={() =>
                openAddModal({
                  domain: 'xd.local',
                  upstream: `http://127.0.0.1:${webuiPort}`,
                  tls_mode: 'http',
                  note: 'MetaCubeXD 面板（80 端口直达）',
                })
              }
            >
              + 面板 xd.local (80端口)
            </Button>
            <Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => openAddModal()}>
              添加域名映射
            </Button>
          </Space>
        }
      >
        <Table
          size="middle"
          rowKey="id"
          loading={loading}
          dataSource={routes}
          columns={columns}
          pagination={false}
          locale={{ emptyText: '暂无内网域名映射，点击右上角「添加域名映射」快速配置（如 app.example.com → 192.168.1.10:8080）' }}
          scroll={{ x: 820 }}
        />
      </Card>

      <Collapse
        items={[
          {
            key: 'preview',
            label: '查看当前生成的 Caddyfile 配置预览（Token 已脱敏）',
            children: (
              <pre
                style={{
                  margin: 0,
                  padding: 12,
                  borderRadius: 8,
                  background: '#0f172a',
                  color: '#e2e8f0',
                  fontSize: 12,
                  overflow: 'auto',
                }}
              >
                {caddyPreview || '# 尚未生成配置'}
              </pre>
            ),
          },
        ]}
      />

      <Modal
        title={editingRoute ? '编辑内网域名映射' : '添加内网域名映射'}
        open={modalOpen}
        onOk={handleSubmitRoute}
        onCancel={() => setModalOpen(false)}
        confirmLoading={submittingRoute}
        okText="保存"
        cancelText="取消"
      >
        <Form form={form} layout="vertical">
          <Form.Item
            name="domain"
            label="公网/内网访问域名"
            rules={[{ required: true, message: '请输入域名，如 op.local 或 app.example.com' }]}
            extra="支持 .local / .lan 等内网短域名（自动启用 HTTP 80 端口 + 内置 mDNS 广播，Mac / iPhone / Windows 免输端口直接访问）"
          >
            <Input
              placeholder="例如 op.local 或 app.example.com"
              onChange={(e) => {
                if (isLocalOnlyDomain(e.target.value) && form.getFieldValue('tls_mode') === 'inherit') {
                  form.setFieldsValue({ tls_mode: 'http' });
                }
              }}
            />
          </Form.Item>
          <Form.Item
            name="upstream"
            label="内网服务目标地址"
            rules={[{ required: true, message: '请输入内网地址，如 192.168.1.10:8080' }]}
            extra="直接填 IP:端口 会自动补全 http://；若上游本身是 HTTPS，请写 https://IP:端口"
          >
            <Input placeholder="例如 192.168.1.10:8080 或 http://192.168.1.10:8080" />
          </Form.Item>
          <Form.Item name="tls_mode" label="HTTPS 证书模式">
            <Select options={ROUTE_TLS_OPTIONS} />
          </Form.Item>
          <Form.Item name="note" label="备注（可选）">
            <Input placeholder="例如 Kura 服务 / NAS 面板" />
          </Form.Item>
          <Space size={24}>
            <Form.Item name="enabled" label="启用此映射" valuePropName="checked">
              <Switch />
            </Form.Item>
            <Form.Item
              name="insecure_skip_verify"
              label="跳过上游 HTTPS 自签证书校验"
              valuePropName="checked"
            >
              <Switch />
            </Form.Item>
          </Space>
        </Form>
      </Modal>
    </Space>
  );
}
