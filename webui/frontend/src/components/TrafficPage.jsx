import React, { useCallback, useEffect, useState } from 'react';
import {
  Badge,
  Button,
  Card,
  Col,
  Input,
  Popconfirm,
  Row,
  Select,
  Space,
  Statistic,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd';
import {
  ClearOutlined,
  DisconnectOutlined,
  ReloadOutlined,
  SearchOutlined,
  SwapOutlined,
} from '@ant-design/icons';
import { apiRequest, formatBytes } from '../api';

const { Text } = Typography;

const POLICY_COLORS = {
  DIRECT: 'green',
  Proxy: 'blue',
  AI: 'purple',
  REJECT: 'red',
};

export default function TrafficPage({ active, onQuickAddRule, onUnauthorized }) {
  const [records, setRecords] = useState([]);
  const [sources, setSources] = useState([]);
  const [stats, setStats] = useState({ total: 0, active_count: 0, total_upload: 0, total_download: 0, source_count: 0 });
  const [loading, setLoading] = useState(false);

  const [query, setQuery] = useState('');
  const [sourceIp, setSourceIp] = useState('');
  const [policy, setPolicy] = useState('');
  const [activeOnly, setActiveOnly] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);

  const fetchRecords = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const params = new URLSearchParams();
        if (query.trim()) params.set('q', query.trim());
        if (sourceIp) params.set('source_ip', sourceIp);
        if (policy) params.set('policy', policy);
        if (activeOnly) params.set('active_only', '1');
        params.set('limit', '200');

        const res = await apiRequest(`/api/proxy-records?${params.toString()}`, { onUnauthorized });
        if (res.ok) {
          setRecords(res.data.records || []);
          setSources(res.data.sources || []);
          setStats(res.data.stats || {});
        }
      } catch (_) {
        // handled by apiRequest
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [query, sourceIp, policy, activeOnly, onUnauthorized]
  );

  useEffect(() => {
    if (active) {
      fetchRecords(false);
    }
  }, [active, fetchRecords]);

  useEffect(() => {
    if (!active || !autoRefresh) return undefined;
    const timer = setInterval(() => {
      fetchRecords(true);
    }, 3000);
    return () => clearInterval(timer);
  }, [active, autoRefresh, fetchRecords]);

  const handleClear = async () => {
    try {
      const res = await apiRequest('/api/proxy-records', { method: 'DELETE', onUnauthorized });
      if (res.ok) {
        message.success('已清空历史代理记录');
        fetchRecords(false);
      }
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    }
  };

  const handleDisconnect = async (connId) => {
    try {
      const res = await apiRequest(`/api/connections/${encodeURIComponent(connId)}`, {
        method: 'DELETE',
        onUnauthorized,
      });
      if (res.ok) {
        message.success('已断开连接');
        fetchRecords(true);
      } else {
        message.error('断开连接失败（可能连接已自然关闭）');
      }
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    }
  };

  const columns = [
    {
      title: '状态 / 时间',
      key: 'status',
      width: 155,
      render: (_, rec) => (
        <Space direction="vertical" size={0}>
          <Badge status={rec.active ? 'processing' : 'default'} text={rec.active ? '活跃中' : '已结束'} />
          <Text type="secondary" style={{ fontSize: 11 }}>{rec.last_seen_at || rec.started_at}</Text>
        </Space>
      ),
    },
    {
      title: '来源设备（谁）',
      dataIndex: 'source_ip',
      key: 'source_ip',
      width: 140,
      render: (ip, rec) => (
        <Tooltip title="点击按此设备 IP 筛选">
          <Tag
            color="cyan"
            style={{ cursor: 'pointer' }}
            onClick={() => setSourceIp(ip === sourceIp ? '' : ip)}
          >
            {ip || '-'}
          </Tag>
          {rec.inbound_type && (
            <div>
              <Text type="secondary" style={{ fontSize: 11 }}>
                {rec.inbound_type} / {rec.network}
              </Text>
            </div>
          )}
        </Tooltip>
      ),
    },
    {
      title: '访问目标（访问了什么）',
      key: 'target',
      ellipsis: true,
      render: (_, rec) => {
        const primary = rec.host || rec.destination_ip || '-';
        const port = rec.destination_port ? `:${rec.destination_port}` : '';
        return (
          <Space direction="vertical" size={0} style={{ maxWidth: 260 }}>
            <Tooltip title={`${primary}${port}`}>
              <Text strong ellipsis style={{ maxWidth: 250 }}>{primary}{port}</Text>
            </Tooltip>
            {rec.host && rec.destination_ip && (
              <Text type="secondary" style={{ fontSize: 11 }}>{rec.destination_ip}</Text>
            )}
          </Space>
        );
      },
    },
    {
      title: '命中规则（用的什么规则）',
      key: 'rule',
      width: 190,
      render: (_, rec) => (
        <Space direction="vertical" size={2}>
          <Tag color="geekblue">{rec.rule || 'Match'}</Tag>
          {rec.rule_payload && (
            <Text code style={{ fontSize: 11 }}>{rec.rule_payload}</Text>
          )}
        </Space>
      ),
    },
    {
      title: '出站链路（策略 → 节点）',
      key: 'chains',
      width: 210,
      render: (_, rec) => {
        const reversed = [...(rec.chains || [])].reverse();
        if (!reversed.length) return <Tag>{rec.policy || '-'}</Tag>;
        const topPolicy = reversed[0];
        return (
          <Space wrap size={[4, 4]}>
            <Tag color={POLICY_COLORS[topPolicy] || 'blue'}>{topPolicy}</Tag>
            {reversed.slice(1).map((node, idx) => (
              <Tag key={idx} style={{ margin: 0 }}>{node}</Tag>
            ))}
          </Space>
        );
      },
    },
    {
      title: '流量',
      key: 'traffic',
      width: 115,
      render: (_, rec) => (
        <Space direction="vertical" size={0}>
          <Text style={{ fontSize: 12 }}>↓ {formatBytes(rec.download)}</Text>
          <Text type="secondary" style={{ fontSize: 11 }}>↑ {formatBytes(rec.upload)}</Text>
        </Space>
      ),
    },
    {
      title: '快速排查修正',
      key: 'action',
      width: 150,
      render: (_, rec) => {
        const targetHost = rec.host;
        return (
          <Space size={4} wrap>
            {targetHost && onQuickAddRule && (
              <>
                <Button
                  size="small"
                  onClick={() => onQuickAddRule(`- DOMAIN-SUFFIX,${targetHost},DIRECT`)}
                >
                  改直连
                </Button>
                <Button
                  size="small"
                  onClick={() => onQuickAddRule(`- DOMAIN-SUFFIX,${targetHost},Proxy`)}
                >
                  改代理
                </Button>
              </>
            )}
            {rec.active && (
              <Tooltip title="断开此活跃连接">
                <Button
                  size="small"
                  danger
                  icon={<DisconnectOutlined />}
                  onClick={() => handleDisconnect(rec.conn_id)}
                />
              </Tooltip>
            )}
          </Space>
        );
      },
    },
  ];

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Row gutter={[16, 16]}>
        <Col xs={12} sm={6}>
          <Card size="small">
            <Statistic title="当前活跃连接" value={stats.active_count || 0} valueStyle={{ color: '#52c41a', fontSize: 20 }} />
          </Card>
        </Col>
        <Col xs={12} sm={6}>
          <Card size="small">
            <Statistic title="近期保留记录" value={stats.total || 0} suffix="/ 500" valueStyle={{ fontSize: 20 }} />
          </Card>
        </Col>
        <Col xs={12} sm={6}>
          <Card size="small">
            <Statistic title="活跃来源设备" value={stats.source_count || 0} suffix="台" valueStyle={{ fontSize: 20 }} />
          </Card>
        </Col>
        <Col xs={12} sm={6}>
          <Card size="small">
            <Statistic
              title="记录累计下行"
              value={formatBytes(stats.total_download || 0)}
              valueStyle={{ fontSize: 20 }}
            />
          </Card>
        </Col>
      </Row>

      <Card
        title={
          <Space>
            <SwapOutlined />
            <span>最近代理记录（自动采集并留存最近 500 条）</span>
          </Space>
        }
        extra={
          <Space wrap>
            <Space size={4}>
              <Text type="secondary" style={{ fontSize: 12 }}>3秒自动刷新</Text>
              <Switch size="small" checked={autoRefresh} onChange={setAutoRefresh} />
            </Space>
            <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => fetchRecords(false)}>
              刷新
            </Button>
            <Popconfirm title="确认清空历史代理记录？" onConfirm={handleClear}>
              <Button size="small" icon={<ClearOutlined />}>
                清空记录
              </Button>
            </Popconfirm>
          </Space>
        }
      >
        <Space wrap style={{ marginBottom: 14, width: '100%' }}>
          <Input
            style={{ width: 260 }}
            prefix={<SearchOutlined />}
            placeholder="搜索域名 / IP / 规则 / 节点"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onPressEnter={() => fetchRecords(false)}
            allowClear
          />
          <Select
            style={{ width: 180 }}
            placeholder="筛选来源设备 IP"
            value={sourceIp || undefined}
            onChange={(v) => setSourceIp(v || '')}
            allowClear
            options={sources.map((ip) => ({ value: ip, label: ip }))}
          />
          <Select
            style={{ width: 150 }}
            placeholder="筛选出站策略"
            value={policy || undefined}
            onChange={(v) => setPolicy(v || '')}
            allowClear
            options={[
              { value: 'DIRECT', label: 'DIRECT（直连）' },
              { value: 'Proxy', label: 'Proxy（代理）' },
              { value: 'AI', label: 'AI（AI组）' },
              { value: 'REJECT', label: 'REJECT（屏蔽）' },
            ]}
          />
          <Space size={4}>
            <Text type="secondary" style={{ fontSize: 12 }}>仅看活跃</Text>
            <Switch size="small" checked={activeOnly} onChange={setActiveOnly} />
          </Space>
        </Space>

        <Table
          rowKey="conn_id"
          size="small"
          loading={loading}
          columns={columns}
          dataSource={records}
          scroll={{ x: 960 }}
          pagination={{ pageSize: 20, showSizeChanger: true, showTotal: (t) => `共 ${t} 条记录` }}
          locale={{ emptyText: '暂无代理记录（确认 slipstream-core 已运行且局域网有设备经过本机代理）' }}
        />
      </Card>
    </Space>
  );
}
