import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Col,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Row,
  Select,
  Space,
  Steps,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd';
import {
  CloudSyncOutlined,
  DeleteOutlined,
  EditOutlined,
  GlobalOutlined,
  PlusOutlined,
  UndoOutlined,
} from '@ant-design/icons';
import { apiRequest, formatDuration } from '../api';

const { Text } = Typography;

const STRATEGY_META = {
  'url-test': { label: '自动测速 (url-test)', color: 'blue' },
  fallback: { label: '故障转移 (fallback)', color: 'green' },
  'load-balance': { label: '负载均衡 (load-balance)', color: 'purple' },
  select: { label: '手动选择 (select)', color: 'default' },
};

export default function RoutingPage({ active, onApplied, onLog, onUnauthorized }) {
  const [regions, setRegions] = useState([]);
  const [services, setServices] = useState([]);
  const [subscriptions, setSubscriptions] = useState([]);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingRegion, setEditingRegion] = useState(null);
  const [modalSaving, setModalSaving] = useState(false);
  const [form] = Form.useForm();

  const loadRouting = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest('/api/routing', { onUnauthorized });
      if (res.ok) {
        setRegions(res.data.regions || []);
        setServices(res.data.services || []);
        setSubscriptions(res.data.subscriptions || []);
      }
    } catch (_) {
      // handled in apiRequest
    } finally {
      setLoading(false);
    }
  }, [onUnauthorized]);

  useEffect(() => {
    if (active) {
      loadRouting();
    }
  }, [active, loadRouting]);

  const enabledSubs = subscriptions.filter((s) => s.enabled);
  const enabledRegions = regions.filter((r) => r.enabled);

  const targetOptions = [
    {
      label: '区域转发策略组',
      options: enabledRegions.map((r) => ({ value: r.name, label: r.name })),
    },
    {
      label: '单机场自动组',
      options: enabledSubs.map((s) => ({ value: `Auto-${s.name}`, label: `Auto-${s.name} (${s.slug})` })),
    },
    {
      label: '内置基础策略',
      options: [
        { value: 'Proxy', label: 'Proxy（全局主代理组）' },
        { value: 'DIRECT', label: 'DIRECT（直连放行）' },
        { value: 'REJECT', label: 'REJECT（拦截屏蔽）' },
      ],
    },
  ];

  const openCreateModal = () => {
    setEditingRegion(null);
    form.setFieldsValue({
      name: '',
      strategy: 'url-test',
      filter_regex: '',
      providers: [],
      tolerance: 50,
      interval_sec: 300,
      priority: (regions.length + 1) * 10,
      enabled: true,
    });
    setModalOpen(true);
  };

  const openEditModal = (rec) => {
    setEditingRegion(rec);
    form.setFieldsValue({
      name: rec.name,
      strategy: rec.strategy,
      filter_regex: rec.filter_regex,
      providers: rec.providers || [],
      tolerance: rec.tolerance ?? 50,
      interval_sec: rec.interval_sec ?? 300,
      priority: rec.priority ?? 100,
      enabled: rec.enabled,
    });
    setModalOpen(true);
  };

  const handleModalOk = async () => {
    try {
      const vals = await form.validateFields();
      setModalSaving(true);
      const body = {
        name: vals.name.trim(),
        strategy: vals.strategy,
        filter_regex: (vals.filter_regex || '').trim(),
        providers: vals.providers || [],
        tolerance: Number(vals.tolerance ?? 50),
        interval_sec: Number(vals.interval_sec ?? 300),
        priority: Number(vals.priority ?? 100),
        enabled: !!vals.enabled,
      };
      const path = editingRegion ? `/api/routing/regions/${editingRegion.id}` : '/api/routing/regions';
      const method = editingRegion ? 'PUT' : 'POST';
      const res = await apiRequest(path, { method, body, onUnauthorized });
      if (res.ok) {
        message.success(editingRegion ? '区域组已更新' : '已新增区域组');
        setModalOpen(false);
        await loadRouting();
      } else {
        message.error(res.data.error || '保存失败');
      }
    } catch (err) {
      if (err?.errorFields) return;
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setModalSaving(false);
    }
  };

  const handleToggleRegion = async (rec, checked) => {
    const res = await apiRequest(`/api/routing/regions/${rec.id}`, {
      method: 'PUT',
      body: { enabled: checked },
      onUnauthorized,
    });
    if (res.ok) {
      message.success(`${rec.name} 已${checked ? '启用' : '停用'}`);
      await loadRouting();
    }
  };

  const handleDeleteRegion = async (rec) => {
    const res = await apiRequest(`/api/routing/regions/${rec.id}`, {
      method: 'DELETE',
      onUnauthorized,
    });
    if (res.ok) {
      message.success(`已删除区域组 ${rec.name}`);
      await loadRouting();
    }
  };

  const handleUpdateService = async (rec, fields) => {
    const res = await apiRequest(`/api/routing/services/${rec.id}`, {
      method: 'PUT',
      body: fields,
      onUnauthorized,
    });
    if (res.ok) {
      message.success(`${rec.name} 分流策略已保存到 SQLite`);
      await loadRouting();
    } else {
      message.error(res.data.error || '更新失败');
    }
  };

  const handleResetDefaults = async () => {
    const res = await apiRequest('/api/routing/reset-defaults', { method: 'POST', body: {}, onUnauthorized });
    if (res.ok) {
      message.success('已恢复业内推荐默认区域与服务分流配置');
      await loadRouting();
    }
  };

  const handleApply = async () => {
    setApplying(true);
    try {
      const res = await apiRequest('/api/actions/update', { method: 'POST', body: {}, onUnauthorized });
      const elapsed = formatDuration(res.data.elapsed_ms);
      onLog(`应用区域与服务分流配置（用时 ${elapsed}）`, res.data.output || res.data.error || '完成', res.ok);
      if (res.ok) {
        message.success(`区域与分流规则已预检并热重载生效（用时 ${elapsed}）`);
        if (onApplied) await onApplied();
      } else {
        message.error('应用失败，已保留现网原配置，请查看执行日志');
      }
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setApplying(false);
    }
  };

  const subNameMap = Object.fromEntries(subscriptions.map((s) => [s.slug, s.name]));

  const regionColumns = [
    { title: '优先级', dataIndex: 'priority', key: 'priority', width: 74, render: (p) => <Tag>{p}</Tag> },
    { title: '区域名称', dataIndex: 'name', key: 'name', width: 130, render: (n) => <Text strong>{n}</Text> },
    {
      title: '转发方式',
      dataIndex: 'strategy',
      key: 'strategy',
      width: 170,
      render: (s) => {
        const meta = STRATEGY_META[s] || { label: s, color: 'default' };
        return <Tag color={meta.color}>{meta.label}</Tag>;
      },
    },
    {
      title: '节点来源机场',
      dataIndex: 'providers',
      key: 'providers',
      width: 190,
      render: (provs) => {
        if (!provs || provs.length === 0) return <Tag color="cyan">全部启用机场</Tag>;
        return (
          <Space wrap size={4}>
            {provs.map((slug) => (
              <Tag key={slug} color="geekblue">{subNameMap[slug] || slug}</Tag>
            ))}
          </Space>
        );
      },
    },
    {
      title: '节点匹配正则',
      dataIndex: 'filter_regex',
      key: 'filter_regex',
      ellipsis: true,
      render: (rx) => (
        <Tooltip title={rx}>
          <Text code style={{ fontSize: 11 }}>{rx || '全部节点'}</Text>
        </Tooltip>
      ),
    },
    {
      title: '启用',
      dataIndex: 'enabled',
      key: 'enabled',
      width: 72,
      render: (en, rec) => <Switch size="small" checked={en} onChange={(c) => handleToggleRegion(rec, c)} />,
    },
    {
      title: '操作',
      key: 'action',
      width: 100,
      render: (_, rec) => (
        <Space size={4}>
          <Button size="small" icon={<EditOutlined />} onClick={() => openEditModal(rec)} />
          <Popconfirm title={`确认删除区域组「${rec.name}」？`} onConfirm={() => handleDeleteRegion(rec)}>
            <Button size="small" danger icon={<DeleteOutlined />} />
          </Popconfirm>
        </Space>
      ),
    },
  ];

  const serviceColumns = [
    {
      title: '顺序',
      dataIndex: 'priority',
      key: 'priority',
      width: 80,
      render: (p, rec) => (
        <InputNumber
          size="small"
          min={1}
          max={999}
          value={p}
          style={{ width: 64 }}
          onBlur={(e) => {
            const val = Number(e.target.value);
            if (!Number.isNaN(val) && val !== p) handleUpdateService(rec, { priority: val });
          }}
        />
      ),
    },
    {
      title: '业务服务',
      key: 'name',
      width: 240,
      render: (_, rec) => (
        <Space direction="vertical" size={0}>
          <Text strong>{rec.name}</Text>
          <Text type="secondary" style={{ fontSize: 12 }}>{rec.description}</Text>
        </Space>
      ),
    },
    {
      title: '默认转发目标（走哪个地区/机场）',
      dataIndex: 'target',
      key: 'target',
      width: 250,
      render: (target, rec) => (
        <Select
          style={{ width: '100%' }}
          value={target}
          options={targetOptions}
          onChange={(val) => handleUpdateService(rec, { target: val })}
        />
      ),
    },
    {
      title: '匹配规则集 (.mrs)',
      key: 'ruleset',
      render: (_, rec) => (
        <Space direction="vertical" size={2}>
          {rec.ruleset_path && <Text code style={{ fontSize: 11 }}>{rec.ruleset_path}</Text>}
          {rec.ruleset_ip_path && <Text code style={{ fontSize: 11 }}>{rec.ruleset_ip_path}</Text>}
        </Space>
      ),
    },
    {
      title: '启用',
      dataIndex: 'enabled',
      key: 'enabled',
      width: 72,
      render: (en, rec) => (
        <Switch size="small" checked={en} onChange={(c) => handleUpdateService(rec, { enabled: c })} />
      ),
    },
  ];

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card size="small" title="分流规则匹配优先级（业内标准 ACL4SSR / MetaCubeX 架构）">
        <Steps
          size="small"
          current={5}
          items={[
            { title: '1. 自定义规则', description: '最高优先级例外' },
            { title: '2. 私有网络', description: '局域网直连' },
            { title: '3. 服务分流', description: '按顺序命中 AI/流媒体' },
            { title: '4. 国内直连', description: 'cn 域名与 IP' },
            { title: '5. 海外兜底', description: 'MATCH → Proxy' },
          ]}
        />
      </Card>

      <Card
        title={
          <Space>
            <GlobalOutlined />
            <span>区域转发策略与业务服务分流</span>
          </Space>
        }
        extra={
          <Space wrap>
            <Popconfirm
              title="恢复为业内推荐默认区域与服务分流配置？"
              description="会重置区域组与服务默认目标，不影响已添加的机场订阅。"
              onConfirm={handleResetDefaults}
            >
              <Button icon={<UndoOutlined />}>恢复默认推荐</Button>
            </Popconfirm>
            <Button type="primary" icon={<CloudSyncOutlined />} loading={applying} onClick={handleApply}>
              应用到 mihomo（预检 + 热重载）
            </Button>
          </Space>
        }
      >
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 14 }}
          message="多机场协同：每个区域组既可合并「全部启用机场」统一测速选最优，也可限定「仅使用指定机场」；每个业务服务可独立指定走哪个区域组、单机场或直连，修改后立即存入 SQLite，点击右上角「应用到 mihomo」生效。"
        />

        <Tabs
          items={[
            {
              key: 'services',
              label: `业务服务分流 (${services.filter((s) => s.enabled).length}/${services.length})`,
              children: (
                <Table
                  rowKey="id"
                  size="middle"
                  loading={loading}
                  columns={serviceColumns}
                  dataSource={services}
                  pagination={false}
                />
              ),
            },
            {
              key: 'regions',
              label: `区域转发策略组 (${regions.filter((r) => r.enabled).length}/${regions.length})`,
              children: (
                <Space direction="vertical" size={12} style={{ width: '100%' }}>
                  <div>
                    <Button icon={<PlusOutlined />} onClick={openCreateModal}>
                      新增区域组
                    </Button>
                  </div>
                  <Table
                    rowKey="id"
                    size="middle"
                    loading={loading}
                    columns={regionColumns}
                    dataSource={regions}
                    pagination={false}
                  />
                </Space>
              ),
            },
          ]}
        />
      </Card>

      <Modal
        title={editingRegion ? `编辑区域组：${editingRegion.name}` : '新增区域转发策略组'}
        open={modalOpen}
        onCancel={() => setModalOpen(false)}
        onOk={handleModalOk}
        confirmLoading={modalSaving}
        okText="保存"
        width={600}
      >
        <Form form={form} layout="vertical">
          <Row gutter={12}>
            <Col span={14}>
              <Form.Item label="区域组名称" name="name" rules={[{ required: true, message: '请输入区域名称' }]}>
                <Input placeholder="例如：🇰🇷 韩国 / 🇭🇰 香港低倍率" />
              </Form.Item>
            </Col>
            <Col span={6}>
              <Form.Item label="优先级" name="priority">
                <InputNumber min={1} max={999} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col span={4}>
              <Form.Item label="启用" name="enabled" valuePropName="checked">
                <Switch />
              </Form.Item>
            </Col>
          </Row>

          <Row gutter={12}>
            <Col span={12}>
              <Form.Item label="转发方式 (策略类型)" name="strategy">
                <Select
                  options={[
                    { value: 'url-test', label: '自动测速选最优 (url-test)' },
                    { value: 'fallback', label: '主备故障转移 (fallback)' },
                    { value: 'load-balance', label: '负载均衡 (load-balance)' },
                    { value: 'select', label: '手动指定节点 (select)' },
                  ]}
                />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item
                label="节点来源机场（留空=全部启用机场）"
                name="providers"
              >
                <Select
                  mode="multiple"
                  allowClear
                  placeholder="全部启用机场"
                  options={subscriptions.map((s) => ({
                    value: s.slug,
                    label: `${s.name} (${s.slug})${s.enabled ? '' : ' [已停用]'}`,
                  }))}
                />
              </Form.Item>
            </Col>
          </Row>

          <Form.Item
            label="节点名称过滤正则 (filter)"
            name="filter_regex"
            extra="留空表示不过滤地区；示例：(?i)(韩|KR|Korea|首尔|🇰🇷)"
          >
            <Input placeholder="(?i)(港|HK|Hong\s?Kong|🇭🇰)" />
          </Form.Item>

          <Row gutter={12}>
            <Col span={12}>
              <Form.Item label="测速容差 tolerance (ms)" name="tolerance">
                <InputNumber min={0} max={2000} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item label="健康测速间隔 interval (秒)" name="interval_sec">
                <InputNumber min={60} max={3600} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
        </Form>
      </Modal>
    </Space>
  );
}
