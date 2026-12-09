import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Badge,
  Button,
  Card,
  Col,
  Descriptions,
  Form,
  Input,
  InputNumber,
  List,
  Modal,
  Popconfirm,
  Row,
  Select,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Typography,
  message,
} from 'antd';
import {
  CheckOutlined,
  CloudSyncOutlined,
  DeleteOutlined,
  EditOutlined,
  LaptopOutlined,
  PlusOutlined,
  RadarChartOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SaveOutlined,
  WifiOutlined,
} from '@ant-design/icons';
import { apiRequest, formatDuration } from '../api';

const { Text } = Typography;

const CATEGORY_OPTIONS = [
  { value: 'laptop', label: '💻 电脑 / 工作站' },
  { value: 'phone', label: '📱 手机 / 平板' },
  { value: 'tv', label: '📺 电视 / Apple TV' },
  { value: 'console', label: '🎮 游戏机 (Switch/PS5)' },
  { value: 'nas', label: '🗄️ NAS / 服务器' },
  { value: 'iot', label: '🔌 智能家居 IoT' },
  { value: 'other', label: '📦 其他设备' },
];

const CATEGORY_LABELS = Object.fromEntries(CATEGORY_OPTIONS.map((o) => [o.value, o.label]));

export default function DevicesPage({ active, onApplied, onLog, onUnauthorized }) {
  const [devices, setDevices] = useState([]);
  const [regions, setRegions] = useState([]);
  const [sentinelCfg, setSentinelCfg] = useState({ enabled: true, notify_new_device: true, traffic_spike_mb: 500, adblock_burst_threshold: 50 });
  const [sentinelEvents, setSentinelEvents] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [tsStatus, setTsStatus] = useState(null);

  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [savingSentinel, setSavingSentinel] = useState(false);

  // Tailscale 表单状态
  const [tsLanCidr, setTsLanCidr] = useState('');
  const [tsAuthKey, setTsAuthKey] = useState('');
  const [tsExitNode, setTsExitNode] = useState(true);
  const [tsBusy, setTsBusy] = useState('');

  // 设备编辑弹窗
  const [modalOpen, setModalOpen] = useState(false);
  const [editingDev, setEditingDev] = useState(null);
  const [devForm] = Form.useForm();

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [dRes, rRes, sRes, tRes] = await Promise.all([
        apiRequest('/api/devices', { onUnauthorized }),
        apiRequest('/api/routing', { onUnauthorized }),
        apiRequest('/api/sentinel', { onUnauthorized }),
        apiRequest('/api/tailscale/status', { onUnauthorized }),
      ]);
      if (dRes.ok) setDevices(dRes.data.devices || []);
      if (rRes.ok) setRegions((rRes.data.regions || []).filter((r) => r.enabled));
      if (sRes.ok) {
        setSentinelCfg(sRes.data.config || {});
        setSentinelEvents(sRes.data.events || []);
        setUnreadCount(sRes.data.unread_count || 0);
      }
      if (tRes.ok) {
        setTsStatus(tRes.data);
        if (!tsLanCidr && tRes.data.suggested_lan) {
          setTsLanCidr(tRes.data.suggested_lan);
        }
      }
    } catch (_) {
      // handled in apiRequest
    } finally {
      setLoading(false);
    }
  }, [onUnauthorized, tsLanCidr]);

  useEffect(() => {
    if (active) loadAll();
  }, [active, loadAll]);

  const policyOptions = [
    { value: '', label: '默认（跟随全局分流规则）' },
    { value: 'DIRECT', label: 'DIRECT（该设备全部直连）' },
    { value: 'Proxy', label: 'Proxy（该设备全部走主代理）' },
    { value: 'AI', label: 'AI（强制走 AI 策略组）' },
    ...regions.map((r) => ({ value: r.name, label: `区域组：${r.name}` })),
    { value: 'REJECT', label: 'REJECT（阻断该设备联网）' },
  ];

  const openEditDevice = (rec = null) => {
    setEditingDev(rec);
    devForm.setFieldsValue({
      ip: rec?.ip || '',
      alias: rec?.alias || '',
      category: rec?.category || 'other',
      mac: rec?.mac || '',
      policy_override: rec?.policy_override || '',
    });
    setModalOpen(true);
  };

  const handleSaveDeviceModal = async () => {
    try {
      const vals = await devForm.validateFields();
      const res = await apiRequest('/api/devices', { method: 'PUT', body: vals, onUnauthorized });
      if (res.ok) {
        message.success('设备信息已保存到 SQLite');
        setModalOpen(false);
        await loadAll();
      } else {
        message.error(res.data.error || '保存失败');
      }
    } catch (err) {
      if (err?.errorFields) return;
      if (err.message !== '鉴权失败') message.error(err.message);
    }
  };

  const handleQuickPolicy = async (rec, pol) => {
    const res = await apiRequest('/api/devices', {
      method: 'PUT',
      body: { ...rec, policy_override: pol },
      onUnauthorized,
    });
    if (res.ok) {
      message.success(`已更新设备 ${rec.alias || rec.ip} 策略，点击「应用到 mihomo」生效`);
      await loadAll();
    }
  };

  const handleDeleteDevice = async (ip) => {
    const res = await apiRequest(`/api/devices/${encodeURIComponent(ip)}`, { method: 'DELETE', onUnauthorized });
    if (res.ok) {
      message.success(`已移除设备 ${ip}`);
      await loadAll();
    }
  };

  const handleApplyDevices = async () => {
    setApplying(true);
    try {
      const res = await apiRequest('/api/actions/update', { method: 'POST', body: { skip_fetch: true }, onUnauthorized });
      const elapsed = formatDuration(res.data.elapsed_ms);
      onLog(`应用设备级分流策略（用时 ${elapsed}）`, res.data.output || res.data.error || '完成', res.ok);
      if (res.ok) {
        message.success(`设备分流策略已生效（用时 ${elapsed}）`);
        if (onApplied) await onApplied();
      } else {
        message.error('应用失败，请查看执行日志');
      }
    } finally {
      setApplying(false);
    }
  };

  const handleSaveSentinel = async () => {
    setSavingSentinel(true);
    try {
      const res = await apiRequest('/api/sentinel/config', { method: 'PUT', body: sentinelCfg, onUnauthorized });
      if (res.ok) message.success('流量哨兵配置已保存');
    } finally {
      setSavingSentinel(false);
    }
  };

  const handleSentinelScan = async () => {
    setScanning(true);
    try {
      const res = await apiRequest('/api/sentinel/scan', { method: 'POST', body: {}, onUnauthorized });
      if (res.ok) {
        message.success(`巡检完成，新发现 ${res.data.new_events || 0} 条异常事件`);
        await loadAll();
      }
    } finally {
      setScanning(false);
    }
  };

  const handleSentinelAck = async () => {
    const res = await apiRequest('/api/sentinel/ack', { method: 'POST', body: {}, onUnauthorized });
    if (res.ok) {
      message.success('已全部标为已读');
      await loadAll();
    }
  };

  const handleTailscaleAction = async (action) => {
    setTsBusy(action);
    try {
      const body = { action };
      if (action === 'up') {
        body.lan_cidr = tsLanCidr.trim();
        body.auth_key = tsAuthKey.trim();
        body.exit_node = tsExitNode;
      }
      const res = await apiRequest('/api/tailscale/action', { method: 'POST', body, onUnauthorized });
      const elapsed = formatDuration(res.data.elapsed_ms);
      onLog(`Tailscale ${action}（用时 ${elapsed}）`, res.data.output || res.data.error || '完成', res.ok);
      if (res.ok) {
        message.success(`Tailscale ${action} 执行成功`);
        setTsAuthKey('');
        await loadAll();
      } else {
        message.error(`Tailscale ${action} 失败，请查看日志`);
      }
    } finally {
      setTsBusy('');
    }
  };

  const deviceColumns = [
    {
      title: '设备名称 / IP',
      key: 'name',
      width: 220,
      render: (_, rec) => (
        <Space direction="vertical" size={0}>
          <Text strong>{rec.alias || '未命名设备'}</Text>
          <Space size={6}>
            <Tag color="cyan" style={{ margin: 0 }}>{rec.ip}</Tag>
            {rec.mac && <Text type="secondary" style={{ fontSize: 11 }}>{rec.mac}</Text>}
          </Space>
        </Space>
      ),
    },
    {
      title: '类型',
      dataIndex: 'category',
      key: 'category',
      width: 150,
      render: (c) => <Tag>{CATEGORY_LABELS[c] || c}</Tag>,
    },
    {
      title: '设备专属分流策略 (SRC-IP-CIDR)',
      dataIndex: 'policy_override',
      key: 'policy_override',
      width: 240,
      render: (pol, rec) => (
        <Select
          size="small"
          style={{ width: '100%' }}
          value={pol || ''}
          options={policyOptions}
          onChange={(v) => handleQuickPolicy(rec, v)}
        />
      ),
    },
    { title: '最近活跃', dataIndex: 'last_seen_at', key: 'last_seen_at', width: 160 },
    {
      title: '操作',
      key: 'action',
      width: 96,
      render: (_, rec) => (
        <Space size={4}>
          <Button size="small" icon={<EditOutlined />} onClick={() => openEditDevice(rec)} />
          <Popconfirm title={`删除设备记录 ${rec.ip}？`} onConfirm={() => handleDeleteDevice(rec.ip)}>
            <Button size="small" danger icon={<DeleteOutlined />} />
          </Popconfirm>
        </Space>
      ),
    },
  ];

  return (
    <Card
      className="slipstream-card-soft"
      title={
        <Space>
          <LaptopOutlined />
          <span>设备管控、异常流量哨兵与远程回家网关</span>
        </Space>
      }
      extra={
        <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={loadAll}>
          刷新
        </Button>
      }
    >
      <Tabs
        items={[
          {
            key: 'devices',
            label: `局域网设备 (${devices.length})`,
            children: (
              <Space direction="vertical" size={14} style={{ width: '100%' }}>
                <Alert
                  type="info"
                  showIcon
                  message="经过本机代理的局域网设备会自动录入此处。为其起别名后，「代理记录」和「流量分析」将自动显示易读名称；也可以为 Apple TV / Switch / NAS 等设备单独指定专属分流策略。"
                />
                <Space wrap>
                  <Button icon={<PlusOutlined />} onClick={() => openEditDevice(null)}>
                    手动添加设备
                  </Button>
                  <Button type="primary" icon={<CloudSyncOutlined />} loading={applying} onClick={handleApplyDevices}>
                    应用设备策略到 mihomo
                  </Button>
                </Space>
                <Table
                  rowKey="ip"
                  size="middle"
                  loading={loading}
                  columns={deviceColumns}
                  dataSource={devices}
                  pagination={false}
                  scroll={{ x: 840 }}
                  locale={{ emptyText: '暂未发现局域网设备（有设备经过旁路由后会自动出现）' }}
                />
              </Space>
            ),
          },
          {
            key: 'sentinel',
            label: (
              <Space size={6}>
                <span>异常流量哨兵</span>
                {unreadCount > 0 && <Badge count={unreadCount} />}
              </Space>
            ),
            children: (
              <Space direction="vertical" size={16} style={{ width: '100%' }}>
                <Card size="small" title="守护阈值配置">
                  <Row gutter={[16, 16]} align="middle">
                    <Col xs={12} md={5}>
                      <Text type="secondary">启用后台哨兵</Text>
                      <div style={{ marginTop: 6 }}>
                        <Switch
                          checked={sentinelCfg.enabled !== false}
                          onChange={(c) => setSentinelCfg({ ...sentinelCfg, enabled: c })}
                        />
                      </div>
                    </Col>
                    <Col xs={12} md={5}>
                      <Text type="secondary">新设备接入提醒</Text>
                      <div style={{ marginTop: 6 }}>
                        <Switch
                          checked={sentinelCfg.notify_new_device !== false}
                          onChange={(c) => setSentinelCfg({ ...sentinelCfg, notify_new_device: c })}
                        />
                      </div>
                    </Col>
                    <Col xs={12} md={7}>
                      <Text type="secondary">单设备 1 小时流量突发告警 (MB)</Text>
                      <InputNumber
                        min={10}
                        max={100000}
                        style={{ width: '100%', marginTop: 6 }}
                        value={sentinelCfg.traffic_spike_mb}
                        onChange={(v) => setSentinelCfg({ ...sentinelCfg, traffic_spike_mb: v || 500 })}
                      />
                    </Col>
                    <Col xs={12} md={7}>
                      <Text type="secondary">单设备高频广告拦截告警 (次)</Text>
                      <InputNumber
                        min={5}
                        max={5000}
                        style={{ width: '100%', marginTop: 6 }}
                        value={sentinelCfg.adblock_burst_threshold}
                        onChange={(v) => setSentinelCfg({ ...sentinelCfg, adblock_burst_threshold: v || 50 })}
                      />
                    </Col>
                  </Row>
                  <Space style={{ marginTop: 14 }} wrap>
                    <Button type="primary" icon={<SaveOutlined />} loading={savingSentinel} onClick={handleSaveSentinel}>
                      保存哨兵配置
                    </Button>
                    <Button icon={<RadarChartOutlined />} loading={scanning} onClick={handleSentinelScan}>
                      立即执行一次巡检
                    </Button>
                    {unreadCount > 0 && (
                      <Button icon={<CheckOutlined />} onClick={handleSentinelAck}>
                        全部标为已读
                      </Button>
                    )}
                  </Space>
                </Card>

                <Card size="small" title="近期异常与安全事件">
                  <List
                    size="small"
                    dataSource={sentinelEvents}
                    locale={{ emptyText: '一切正常，暂无异常安全事件。' }}
                    renderItem={(ev) => (
                      <List.Item>
                        <List.Item.Meta
                          title={
                            <Space wrap>
                              {!ev.acknowledged && <Badge status="error" />}
                              <Tag color={ev.severity === 'warning' ? 'orange' : 'blue'}>{ev.event_type}</Tag>
                              <Text strong>{ev.title}</Text>
                              <Text type="secondary" style={{ fontSize: 12 }}>{ev.created_at}</Text>
                            </Space>
                          }
                          description={ev.detail}
                        />
                      </List.Item>
                    )}
                  />
                </Card>
              </Space>
            ),
          },
          {
            key: 'tailscale',
            label: (
              <Space size={6}>
                <WifiOutlined />
                <span>远程回家网关 (Tailscale)</span>
              </Space>
            ),
            children: (
              <Space direction="vertical" size={16} style={{ width: '100%' }}>
                <Alert
                  type="info"
                  showIcon
                  message="开启 Tailscale Exit Node + 内网子网路由后，出门在外手机/笔记本连回本机即可无缝享受家庭 Slipstream 的全部机场分流、AI 家宽、全屋去广告与内网 NAS 访问（已自动附加 --accept-dns=false 避免与 53 端口冲突）。"
                />

                <Descriptions size="small" bordered column={{ xs: 1, sm: 2 }}>
                  <Descriptions.Item label="安装状态">
                    <Tag color={tsStatus?.installed ? 'success' : 'default'}>
                      {tsStatus?.installed ? '已安装' : '未安装'}
                    </Tag>
                  </Descriptions.Item>
                  <Descriptions.Item label="运行状态">
                    <Tag color={tsStatus?.backend_state === 'Running' ? 'success' : 'warning'}>
                      {tsStatus?.backend_state || '-'}
                    </Tag>
                  </Descriptions.Item>
                  <Descriptions.Item label="Tailscale IP">
                    <Text code>{tsStatus?.tailscale_ip || '-'}</Text>
                  </Descriptions.Item>
                  <Descriptions.Item label="Exit Node / 路由">
                    {tsStatus?.exit_node ? <Tag color="green">Exit Node 已广播</Tag> : <Tag>未开启</Tag>}
                    {tsStatus?.routes && <Text code style={{ marginLeft: 8 }}>{tsStatus.routes}</Text>}
                  </Descriptions.Item>
                </Descriptions>

                {tsStatus?.auth_url && (
                  <Alert
                    type="warning"
                    showIcon
                    message="请点击下方链接完成 Tailscale 账号授权登录"
                    description={<a href={tsStatus.auth_url} target="_blank" rel="noreferrer">{tsStatus.auth_url}</a>}
                  />
                )}

                <Card size="small" title="配置与启停">
                  <Row gutter={[12, 12]}>
                    <Col xs={24} md={8}>
                      <Text type="secondary">广播的家庭内网网段 (LAN CIDR)</Text>
                      <Input
                        style={{ marginTop: 6 }}
                        value={tsLanCidr}
                        onChange={(e) => setTsLanCidr(e.target.value)}
                        placeholder="例如 192.168.8.0/24"
                      />
                    </Col>
                    <Col xs={24} md={10}>
                      <Text type="secondary">Tailscale Auth Key（可选，在控制台生成可免扫码登录）</Text>
                      <Input.Password
                        style={{ marginTop: 6 }}
                        value={tsAuthKey}
                        onChange={(e) => setTsAuthKey(e.target.value)}
                        placeholder="tskey-auth-..."
                      />
                    </Col>
                    <Col xs={24} md={6}>
                      <Text type="secondary">作为远程出口节点 (Exit Node)</Text>
                      <div style={{ marginTop: 10 }}>
                        <Switch checked={tsExitNode} onChange={setTsExitNode} checkedChildren="开启" unCheckedChildren="仅子网" />
                      </div>
                    </Col>
                  </Row>

                  <Space wrap style={{ marginTop: 14 }}>
                    {!tsStatus?.installed && (
                      <Button
                        type="primary"
                        loading={tsBusy === 'install'}
                        onClick={() => handleTailscaleAction('install')}
                      >
                        一键安装 Tailscale
                      </Button>
                    )}
                    <Button
                      type="primary"
                      icon={<SafetyCertificateOutlined />}
                      loading={tsBusy === 'up'}
                      disabled={!tsStatus?.installed}
                      onClick={() => handleTailscaleAction('up')}
                    >
                      启动远程回家网关
                    </Button>
                    <Button
                      danger
                      loading={tsBusy === 'down'}
                      disabled={!tsStatus?.installed}
                      onClick={() => handleTailscaleAction('down')}
                    >
                      停止 Tailscale
                    </Button>
                  </Space>
                </Card>
              </Space>
            ),
          },
        ]}
      />

      <Modal
        title={editingDev ? `编辑设备：${editingDev.ip}` : '手动添加局域网设备'}
        open={modalOpen}
        onCancel={() => setModalOpen(false)}
        onOk={handleSaveDeviceModal}
        okText="保存"
      >
        <Form form={devForm} layout="vertical">
          <Form.Item label="设备局域网 IP" name="ip" rules={[{ required: true, message: '请输入设备 IP' }]}>
            <Input disabled={!!editingDev} placeholder="例如 192.168.8.39" />
          </Form.Item>
          <Form.Item label="设备别名" name="alias">
            <Input placeholder="例如 客厅 Apple TV / 书房 MacBook / 群晖 NAS" />
          </Form.Item>
          <Form.Item label="设备类型" name="category">
            <Select options={CATEGORY_OPTIONS} />
          </Form.Item>
          <Form.Item label="专属分流策略" name="policy_override">
            <Select options={policyOptions} />
          </Form.Item>
        </Form>
      </Modal>
    </Card>
  );
}
