import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Badge,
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
  RadarChartOutlined,
  SearchOutlined,
  ThunderboltOutlined,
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

const IP_TYPE_META = {
  residential: { label: '🏠 家宽住宅', color: 'green' },
  native: { label: '🌐 原生解锁', color: 'cyan' },
  datacenter: { label: '🏢 普通机房', color: 'default' },
};

const LINE_TYPE_META = {
  iplc: { label: '⚡ 专线 (IPLC/CN2)', color: 'gold' },
  relay: { label: '中转优化', color: 'blue' },
  direct: { label: '直连', color: 'default' },
  standard: { label: '普通', color: 'default' },
};

const REGION_PRESETS = [
  {
    label: '🤖 AI 干净家宽组',
    data: {
      name: '🤖 AI-家宽专线',
      strategy: 'fallback',
      filter_regex: '(?i)(美|US|United\\s?States|日|JP|Japan|新|SG|Singapore)',
      ip_type_filter: 'native_or_residential',
      line_type_filter: 'any',
      priority: 15,
    },
  },
  {
    label: '⚡ 亚太高速专线组',
    data: {
      name: '⚡ 亚太专线',
      strategy: 'url-test',
      filter_regex: '(?i)(港|HK|日|JP|新|SG|台|TW)',
      ip_type_filter: 'any',
      line_type_filter: 'iplc',
      priority: 18,
    },
  },
  {
    label: '📺 流媒体解锁组',
    data: {
      name: '📺 流媒体解锁',
      strategy: 'url-test',
      filter_regex: '(?i)(新|SG|港|HK|台|TW|日|JP)',
      ip_type_filter: 'native_or_residential',
      line_type_filter: 'any',
      priority: 25,
    },
  },
];

function countMatchingNodes(region, nodes) {
  let rx = null;
  if (region.filter_regex) {
    try {
      const cleaned = region.filter_regex.replace(/^\(\?i\)/, '');
      rx = new RegExp(cleaned, 'i');
    } catch (_) {
      return 0;
    }
  }
  const allowedProvs = region.providers && region.providers.length > 0 ? new Set(region.providers) : null;
  return nodes.filter((n) => {
    if (allowedProvs && !allowedProvs.has(n.provider_slug)) return false;
    if (rx && !rx.test(n.name)) return false;
    if (region.ip_type_filter === 'residential' && n.ip_type !== 'residential') return false;
    if (region.ip_type_filter === 'native_or_residential' && !['residential', 'native'].includes(n.ip_type)) return false;
    if (region.line_type_filter === 'iplc' && n.line_type !== 'iplc') return false;
    if (region.max_multiplier && n.multiplier > Number(region.max_multiplier)) return false;
    return true;
  }).length;
}

export default function RoutingPage({ active, onApplied, onLog, onUnauthorized }) {
  const [regions, setRegions] = useState([]);
  const [services, setServices] = useState([]);
  const [subscriptions, setSubscriptions] = useState([]);
  const [nodes, setNodes] = useState([]);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [testingNodes, setTestingNodes] = useState(false);
  const [probingKey, setProbingKey] = useState('');
  const [unlockingKey, setUnlockingKey] = useState('');

  // 节点筛选条件
  const [nodeQuery, setNodeQuery] = useState('');
  const [nodeAirport, setNodeAirport] = useState('');
  const [nodeIpType, setNodeIpType] = useState('');
  const [nodeLineType, setNodeLineType] = useState('');

  const [modalOpen, setModalOpen] = useState(false);
  const [editingRegion, setEditingRegion] = useState(null);
  const [modalSaving, setModalSaving] = useState(false);
  const [form] = Form.useForm();
  const watchedForm = Form.useWatch([], form);

  const loadRouting = useCallback(async () => {
    setLoading(true);
    try {
      const [rRes, nRes] = await Promise.all([
        apiRequest('/api/routing', { onUnauthorized }),
        apiRequest('/api/nodes', { onUnauthorized }),
      ]);
      if (rRes.ok) {
        setRegions(rRes.data.regions || []);
        setServices(rRes.data.services || []);
        setSubscriptions(rRes.data.subscriptions || []);
      }
      if (nRes.ok) {
        setNodes(nRes.data.nodes || []);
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

  const openCreateModal = (preset = null) => {
    setEditingRegion(null);
    form.setFieldsValue({
      name: preset?.name || '',
      strategy: preset?.strategy || 'url-test',
      filter_regex: preset?.filter_regex || '',
      providers: [],
      ip_type_filter: preset?.ip_type_filter || 'any',
      line_type_filter: preset?.line_type_filter || 'any',
      max_multiplier: preset?.max_multiplier ?? null,
      custom_exclude: '',
      tolerance: 50,
      interval_sec: 300,
      priority: preset?.priority || (regions.length + 1) * 10,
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
      ip_type_filter: rec.ip_type_filter || 'any',
      line_type_filter: rec.line_type_filter || 'any',
      max_multiplier: rec.max_multiplier ?? null,
      custom_exclude: rec.custom_exclude || '',
      tolerance: rec.tolerance ?? 50,
      interval_sec: rec.interval_sec ?? 300,
      priority: rec.priority ?? 100,
      enabled: rec.enabled,
    });
    setModalOpen(true);
  };

  const modalPreviewCount = useMemo(() => {
    if (!modalOpen || !watchedForm) return 0;
    return countMatchingNodes(watchedForm, nodes);
  }, [modalOpen, watchedForm, nodes]);

  const handleModalOk = async () => {
    try {
      const vals = await form.validateFields();
      setModalSaving(true);
      const body = {
        name: vals.name.trim(),
        strategy: vals.strategy,
        filter_regex: (vals.filter_regex || '').trim(),
        providers: vals.providers || [],
        ip_type_filter: vals.ip_type_filter || 'any',
        line_type_filter: vals.line_type_filter || 'any',
        max_multiplier: vals.max_multiplier ?? null,
        custom_exclude: (vals.custom_exclude || '').trim(),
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

  const handleHealthcheckAll = async () => {
    setTestingNodes(true);
    try {
      const res = await apiRequest('/api/nodes/healthcheck', { method: 'POST', body: {}, onUnauthorized });
      if (res.ok) {
        setNodes(res.data.nodes || []);
        message.success(`已完成 ${(res.data.checked || []).length} 个机场的全量节点测速`);
      }
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setTestingNodes(false);
    }
  };

  const handleUpdateNodeProfile = async (rec, patch) => {
    const res = await apiRequest('/api/nodes/profile', {
      method: 'PUT',
      body: {
        node_key: rec.node_key,
        provider_slug: rec.provider_slug,
        node_name: rec.name,
        ...patch,
      },
      onUnauthorized,
    });
    if (res.ok) {
      message.success(`已更新节点「${rec.name}」标签并持久化到 SQLite`);
      await loadRouting();
    }
  };

  const handleProbeNodeIp = async (rec) => {
    setProbingKey(rec.node_key);
    try {
      const res = await apiRequest('/api/nodes/probe-ip', {
        method: 'POST',
        body: { provider_slug: rec.provider_slug, node_name: rec.name },
        onUnauthorized,
      });
      if (res.ok && res.data.profile) {
        const p = res.data.profile;
        message.success(
          `体检完成：${p.exit_ip} (${p.isp}) → ${p.is_hosting ? '机房 IDC' : '🏠 家宽住宅'}（${formatDuration(res.data.elapsed_ms)}）`
        );
        await loadRouting();
      } else {
        message.error(res.data.error || '节点 IP 体检失败');
      }
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setProbingKey('');
    }
  };

  const handleCheckUnlock = async (rec) => {
    setUnlockingKey(rec.node_key);
    try {
      const res = await apiRequest('/api/nodes/check-unlock', {
        method: 'POST',
        body: { provider_slug: rec.provider_slug, node_name: rec.name },
        onUnauthorized,
      });
      if (res.ok) {
        message.success(`节点「${rec.name}」解锁检测完成（用时 ${formatDuration(res.data.elapsed_ms)}）`);
        await loadRouting();
      } else {
        message.error(res.data.error || '解锁检测失败');
      }
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setUnlockingKey('');
    }
  };

  const subNameMap = Object.fromEntries(subscriptions.map((s) => [s.slug, s.name]));

  const filteredNodes = useMemo(() => {
    return nodes.filter((n) => {
      if (nodeAirport && n.provider_slug !== nodeAirport) return false;
      if (nodeIpType && n.ip_type !== nodeIpType) return false;
      if (nodeLineType && n.line_type !== nodeLineType) return false;
      if (nodeQuery.trim()) {
        const q = nodeQuery.trim().toLowerCase();
        const hay = `${n.name} ${n.airport_name} ${n.region} ${n.isp} ${n.exit_ip}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [nodes, nodeAirport, nodeIpType, nodeLineType, nodeQuery]);

  const regionColumns = [
    { title: '顺序', dataIndex: 'priority', key: 'priority', width: 64, render: (p) => <Tag>{p}</Tag> },
    { title: '区域名称', dataIndex: 'name', key: 'name', width: 135, render: (n) => <Text strong>{n}</Text> },
    {
      title: '转发方式',
      dataIndex: 'strategy',
      key: 'strategy',
      width: 160,
      render: (s) => {
        const meta = STRATEGY_META[s] || { label: s, color: 'default' };
        return <Tag color={meta.color}>{meta.label}</Tag>;
      },
    },
    {
      title: '来源机场',
      dataIndex: 'providers',
      key: 'providers',
      width: 155,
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
      title: '质量筛选（家宽/专线）',
      key: 'quality',
      width: 185,
      render: (_, rec) => (
        <Space wrap size={4}>
          {rec.ip_type_filter === 'residential' && <Tag color="green">仅家宽</Tag>}
          {rec.ip_type_filter === 'native_or_residential' && <Tag color="cyan">家宽/原生</Tag>}
          {rec.line_type_filter === 'iplc' && <Tag color="gold">仅专线</Tag>}
          {rec.max_multiplier && <Tag>≤{rec.max_multiplier}x</Tag>}
          {(!rec.ip_type_filter || rec.ip_type_filter === 'any') && (!rec.line_type_filter || rec.line_type_filter === 'any') && !rec.max_multiplier && (
            <Text type="secondary" style={{ fontSize: 12 }}>不限质量</Text>
          )}
        </Space>
      ),
    },
    {
      title: '命中节点',
      key: 'hits',
      width: 88,
      align: 'center',
      render: (_, rec) => {
        const cnt = countMatchingNodes(rec, nodes);
        return <Badge count={cnt} showZero color={cnt > 0 ? '#52c41a' : '#94a3b8'} />;
      },
    },
    {
      title: '启用',
      dataIndex: 'enabled',
      key: 'enabled',
      width: 68,
      render: (en, rec) => <Switch size="small" checked={en} onChange={(c) => handleToggleRegion(rec, c)} />,
    },
    {
      title: '操作',
      key: 'action',
      width: 96,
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
      width: 76,
      render: (p, rec) => (
        <InputNumber
          size="small"
          min={1}
          max={999}
          value={p}
          style={{ width: 60 }}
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

  const nodeColumns = [
    {
      title: '节点名称',
      dataIndex: 'name',
      key: 'name',
      width: 230,
      ellipsis: true,
      render: (name, rec) => (
        <Space direction="vertical" size={0}>
          <Tooltip title={name}>
            <Text strong ellipsis style={{ maxWidth: 215 }}>{name}</Text>
          </Tooltip>
          <Text type="secondary" style={{ fontSize: 11 }}>
            {rec.protocol || '-'} · {rec.region}
          </Text>
        </Space>
      ),
    },
    {
      title: '所属机场',
      dataIndex: 'airport_name',
      key: 'airport_name',
      width: 115,
      render: (a) => <Tag color="geekblue">{a}</Tag>,
    },
    {
      title: 'IP 属性（家宽/机房）',
      dataIndex: 'ip_type',
      key: 'ip_type',
      width: 145,
      render: (val, rec) => (
        <Select
          size="small"
          style={{ width: 130 }}
          value={val}
          onChange={(v) => handleUpdateNodeProfile(rec, { ip_type: v })}
          options={[
            { value: 'residential', label: '🏠 家宽住宅' },
            { value: 'native', label: '🌐 原生解锁' },
            { value: 'datacenter', label: '🏢 普通机房' },
          ]}
        />
      ),
    },
    {
      title: '线路质量',
      dataIndex: 'line_type',
      key: 'line_type',
      width: 135,
      render: (val, rec) => (
        <Select
          size="small"
          style={{ width: 120 }}
          value={val}
          onChange={(v) => handleUpdateNodeProfile(rec, { line_type: v })}
          options={[
            { value: 'iplc', label: '⚡ 专线' },
            { value: 'relay', label: '中转优化' },
            { value: 'direct', label: '直连' },
            { value: 'standard', label: '普通' },
          ]}
        />
      ),
    },
    {
      title: '倍率',
      dataIndex: 'multiplier',
      key: 'multiplier',
      width: 70,
      render: (m) => <Tag color={m > 1.5 ? 'orange' : m < 1 ? 'green' : 'default'}>{m}x</Tag>,
    },
    {
      title: '延迟',
      dataIndex: 'delay',
      key: 'delay',
      width: 90,
      render: (d) =>
        d > 0 ? (
          <Tag color={d < 100 ? 'success' : d < 250 ? 'warning' : 'error'}>{d} ms</Tag>
        ) : (
          <Tag>未测</Tag>
        ),
    },
    {
      title: '出口 IP / ISP（体检结果）',
      key: 'exit',
      width: 200,
      ellipsis: true,
      render: (_, rec) =>
        rec.exit_ip ? (
          <Space direction="vertical" size={0}>
            <Text code style={{ fontSize: 11 }}>{rec.exit_ip}</Text>
            <Tooltip title={`${rec.isp} (${rec.asn})`}>
              <Text type="secondary" ellipsis style={{ fontSize: 11, maxWidth: 185 }}>
                {rec.isp || rec.country}
              </Text>
            </Tooltip>
          </Space>
        ) : (
          <Text type="secondary" style={{ fontSize: 12 }}>点击右侧体检识别</Text>
        ),
    },
    {
      title: 'AI / 流媒体解锁',
      key: 'unlock',
      width: 210,
      render: (_, rec) => {
        const u = rec.unlock || {};
        if (!Object.keys(u).length) {
          return <Text type="secondary" style={{ fontSize: 12 }}>未检测</Text>;
        }
        const badge = (label, val) => {
          if (!val) return null;
          let color = 'default';
          let text = label;
          if (val === 'yes' || val === 'full') color = 'success';
          else if (val === 'originals') { color = 'warning'; text = `${label}(自制)`; }
          else if (/^[A-Z]{2}$/.test(val)) { color = 'success'; text = `${label}(${val})`; }
          else if (val === 'no') color = 'error';
          return <Tag key={label} color={color} style={{ margin: 0, fontSize: 11 }}>{text}</Tag>;
        };
        return (
          <Space wrap size={[4, 4]}>
            {badge('GPT', u.chatgpt)}
            {badge('Claude', u.claude)}
            {badge('Gemini', u.gemini)}
            {badge('NF', u.netflix)}
            {badge('Disney', u.disney)}
            {badge('YT', u.youtube)}
          </Space>
        );
      },
    },
    {
      title: '操作',
      key: 'action',
      width: 170,
      fixed: 'right',
      render: (_, rec) => (
        <Space size={4}>
          <Button
            size="small"
            icon={<RadarChartOutlined />}
            loading={probingKey === rec.node_key}
            onClick={() => handleProbeNodeIp(rec)}
          >
            IP体检
          </Button>
          <Button
            size="small"
            loading={unlockingKey === rec.node_key}
            onClick={() => handleCheckUnlock(rec)}
          >
            解锁
          </Button>
        </Space>
      ),
    },
  ];

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card size="small" className="slipstream-card-soft" title="分流规则匹配优先级（业内标准 ACL4SSR / MetaCubeX 架构）">
        <Steps
          size="small"
          current={5}
          items={[
            { title: '1. 自定义规则', description: '最高优先级例外' },
            { title: '2. 去广告 / 私有', description: '广告拦截与局域网直连' },
            { title: '3. 业务服务分流', description: '按顺序命中 AI/流媒体' },
            { title: '4. 国内直连', description: 'cn 域名与 IP' },
            { title: '5. 海外兜底', description: 'MATCH → Proxy' },
          ]}
        />
      </Card>

      <Card
        className="slipstream-card-soft"
        title={
          <Space>
            <GlobalOutlined />
            <span>区域转发策略、业务分流与节点质量透视</span>
          </Space>
        }
        extra={
          <Space wrap>
            <Popconfirm
              title="恢复为业内推荐默认区域与服务分流配置？"
              description="会重置区域组与服务默认目标，不影响已添加的机场订阅。"
              onConfirm={handleResetDefaults}
            >
              <Button icon={<UndoOutlined />}>恢复默认</Button>
            </Popconfirm>
            <Button type="primary" icon={<CloudSyncOutlined />} loading={applying} onClick={handleApply}>
              应用到 mihomo（预检 + 热重载）
            </Button>
          </Space>
        }
      >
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
                  <Space wrap>
                    <Button type="primary" icon={<PlusOutlined />} onClick={() => openCreateModal()}>
                      新增区域组
                    </Button>
                    <Text type="secondary" style={{ fontSize: 12 }}>业内场景预设一键添加：</Text>
                    {REGION_PRESETS.map((p) => (
                      <Button key={p.label} size="small" onClick={() => openCreateModal(p.data)}>
                        + {p.label}
                      </Button>
                    ))}
                  </Space>
                  <Table
                    rowKey="id"
                    size="middle"
                    loading={loading}
                    columns={regionColumns}
                    dataSource={regions}
                    pagination={false}
                    scroll={{ x: 960 }}
                  />
                </Space>
              ),
            },
            {
              key: 'nodes',
              label: `节点质量透视 (${nodes.length})`,
              children: (
                <Space direction="vertical" size={12} style={{ width: '100%' }}>
                  <Alert
                    type="info"
                    showIcon
                    message="自动解析所有机场节点的地区、家宽/原生/机房属性、专线与倍率；支持直接下拉手动修正标签，或点击「IP 体检」经该节点探测真实出口 IP 与 ISP 运营商（精准区分家宽住宅 vs 机房 IDC）。"
                  />
                  <Space wrap style={{ justifyContent: 'space-between', width: '100%' }}>
                    <Space wrap>
                      <Input
                        style={{ width: 210 }}
                        prefix={<SearchOutlined />}
                        placeholder="搜索节点名 / ISP / IP"
                        value={nodeQuery}
                        onChange={(e) => setNodeQuery(e.target.value)}
                        allowClear
                      />
                      <Select
                        style={{ width: 140 }}
                        placeholder="按机场筛选"
                        value={nodeAirport || undefined}
                        onChange={(v) => setNodeAirport(v || '')}
                        allowClear
                        options={subscriptions.map((s) => ({ value: s.slug, label: s.name }))}
                      />
                      <Select
                        style={{ width: 135 }}
                        placeholder="按 IP 属性"
                        value={nodeIpType || undefined}
                        onChange={(v) => setNodeIpType(v || '')}
                        allowClear
                        options={[
                          { value: 'residential', label: '🏠 家宽住宅' },
                          { value: 'native', label: '🌐 原生解锁' },
                          { value: 'datacenter', label: '🏢 普通机房' },
                        ]}
                      />
                      <Select
                        style={{ width: 130 }}
                        placeholder="按线路质量"
                        value={nodeLineType || undefined}
                        onChange={(v) => setNodeLineType(v || '')}
                        allowClear
                        options={[
                          { value: 'iplc', label: '⚡ 专线' },
                          { value: 'relay', label: '中转优化' },
                          { value: 'direct', label: '直连' },
                          { value: 'standard', label: '普通' },
                        ]}
                      />
                    </Space>
                    <Button
                      type="primary"
                      icon={<ThunderboltOutlined />}
                      loading={testingNodes}
                      onClick={handleHealthcheckAll}
                    >
                      全量节点测速
                    </Button>
                  </Space>
                  <Table
                    rowKey="node_key"
                    size="small"
                    loading={loading}
                    columns={nodeColumns}
                    dataSource={filteredNodes}
                    scroll={{ x: 1080 }}
                    pagination={{ pageSize: 15, showSizeChanger: true, showTotal: (t) => `共 ${t} 个节点` }}
                    locale={{ emptyText: '暂无已加载节点（请先在「机场订阅」添加并应用到 mihomo）' }}
                  />
                </Space>
              ),
            },
          ]}
        />
      </Card>

      <Modal
        title={
          <Space>
            <span>{editingRegion ? `编辑区域组：${editingRegion.name}` : '新增区域转发策略组'}</span>
            <Tag color={modalPreviewCount > 0 ? 'success' : 'warning'}>
              当前条件实时命中 {modalPreviewCount} 个节点
            </Tag>
          </Space>
        }
        open={modalOpen}
        onCancel={() => setModalOpen(false)}
        onOk={handleModalOk}
        confirmLoading={modalSaving}
        okText="保存到 SQLite"
        width={660}
      >
        <Form form={form} layout="vertical">
          <Row gutter={12}>
            <Col span={14}>
              <Form.Item label="区域组名称" name="name" rules={[{ required: true, message: '请输入区域名称' }]}>
                <Input placeholder="例如：🇺🇸 美国-家宽 / 🇭🇰 香港专线" />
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
                    { value: 'fallback', label: '主备故障转移 (fallback，推荐 AI/办公)' },
                    { value: 'load-balance', label: '负载均衡 (load-balance，推荐下载)' },
                    { value: 'select', label: '手动指定节点 (select)' },
                  ]}
                />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item label="节点来源机场（留空=全部启用机场）" name="providers">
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

          <Row gutter={12}>
            <Col span={8}>
              <Form.Item label="IP 属性要求（家宽/原生）" name="ip_type_filter">
                <Select
                  options={[
                    { value: 'any', label: '不限（含机房）' },
                    { value: 'native_or_residential', label: '🌐 仅家宽 + 原生' },
                    { value: 'residential', label: '🏠 仅家宽住宅' },
                  ]}
                />
              </Form.Item>
            </Col>
            <Col span={8}>
              <Form.Item label="线路质量要求" name="line_type_filter">
                <Select
                  options={[
                    { value: 'any', label: '不限线路' },
                    { value: 'iplc', label: '⚡ 仅专线 (IPLC/IEPL/CN2)' },
                  ]}
                />
              </Form.Item>
            </Col>
            <Col span={8}>
              <Form.Item label="倍率上限（预览参考）" name="max_multiplier">
                <InputNumber min={0.1} max={20} step={0.5} placeholder="不限" style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>

          <Form.Item
            label="地区/关键词过滤正则 (filter)"
            name="filter_regex"
            extra="留空表示不限地区；示例：(?i)(美|US|United\\s?States|🇺🇸)"
          >
            <Input placeholder="(?i)(港|HK|Hong\\s?Kong|🇭🇰)" />
          </Form.Item>

          <Row gutter={12}>
            <Col span={10}>
              <Form.Item label="额外排除关键词（可选）" name="custom_exclude">
                <Input placeholder="例如：高倍率|实验|测试" />
              </Form.Item>
            </Col>
            <Col span={7}>
              <Form.Item label="容差 tolerance (ms)" name="tolerance">
                <InputNumber min={0} max={2000} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col span={7}>
              <Form.Item label="测速间隔 (秒)" name="interval_sec">
                <InputNumber min={60} max={3600} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
        </Form>
      </Modal>
    </Space>
  );
}
