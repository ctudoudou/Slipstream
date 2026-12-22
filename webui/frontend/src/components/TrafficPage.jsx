import React, { useCallback, useEffect, useState } from 'react';
import {
  Badge,
  Button,
  Card,
  Col,
  Dropdown,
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
  DownOutlined,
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
  'REJECT-DROP': 'red',
};

function shortTime(ts) {
  if (!ts) return '-';
  const parts = String(ts).split(' ');
  return parts.length > 1 ? parts[1] : ts;
}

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
  const [regionPolicies, setRegionPolicies] = useState([]);

  useEffect(() => {
    if (!active) return;
    (async () => {
      try {
        const res = await apiRequest('/api/rules/policies', { onUnauthorized });
        if (res.ok && Array.isArray(res.data?.groups)) {
          const rg = res.data.groups.find((g) => g.key === 'region');
          setRegionPolicies((rg?.options || []).map((o) => o.value));
        }
      } catch (_) {
        // ignore
      }
    })();
  }, [active, onUnauthorized]);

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
      title: '状态',
      key: 'status',
      width: 96,
      render: (_, rec) => {
        const fullTs = rec.last_seen_at || rec.started_at || '';
        return (
          <Tooltip title={fullTs}>
            <div style={{ lineHeight: 1.35 }}>
              <Badge
                status={rec.active ? 'processing' : 'default'}
                text={<Text style={{ fontSize: 12 }}>{rec.active ? '活跃' : '结束'}</Text>}
              />
              <div>
                <Text type="secondary" style={{ fontSize: 11, fontVariantNumeric: 'tabular-nums' }}>
                  {shortTime(fullTs)}
                </Text>
              </div>
            </div>
          </Tooltip>
        );
      },
    },
    {
      title: '来源设备',
      dataIndex: 'source_ip',
      key: 'source_ip',
      width: 145,
      render: (ip, rec) => (
        <div style={{ lineHeight: 1.35 }}>
          {rec.device_alias && (
            <div style={{ fontWeight: 600, fontSize: 12, marginBottom: 2 }}>{rec.device_alias}</div>
          )}
          <Tooltip title="点击按此设备 IP 筛选">
            <Tag
              color={ip === sourceIp ? 'blue' : 'cyan'}
              style={{ cursor: 'pointer', marginRight: 0, fontVariantNumeric: 'tabular-nums' }}
              onClick={() => setSourceIp(ip === sourceIp ? '' : ip)}
            >
              {ip || '-'}
            </Tag>
          </Tooltip>
          {rec.inbound_type && (
            <div style={{ marginTop: 2 }}>
              <Text type="secondary" style={{ fontSize: 11 }}>
                {rec.inbound_type} · {rec.network}
              </Text>
            </div>
          )}
        </div>
      ),
    },
    {
      title: '访问目标',
      key: 'target',
      width: 280,
      render: (_, rec) => {
        const primary = rec.host || rec.destination_ip || '-';
        const port = rec.destination_port ? `:${rec.destination_port}` : '';
        const fullTarget = `${primary}${port}`;
        return (
          <div style={{ lineHeight: 1.35, minWidth: 200 }}>
            <Text strong ellipsis={{ tooltip: fullTarget }} copyable={{ text: primary }} style={{ maxWidth: 260, display: 'inline-block', verticalAlign: 'bottom' }}>
              {fullTarget}
            </Text>
            {rec.host && rec.destination_ip && (
              <div>
                <Text type="secondary" style={{ fontSize: 11, fontVariantNumeric: 'tabular-nums' }}>
                  {rec.destination_ip}
                </Text>
              </div>
            )}
          </div>
        );
      },
    },
    {
      title: '命中规则',
      key: 'rule',
      width: 150,
      render: (_, rec) => (
        <div style={{ lineHeight: 1.4 }}>
          <Tag color="geekblue" style={{ marginRight: 0 }}>{rec.rule || 'Match'}</Tag>
          {rec.rule_payload && (
            <div style={{ marginTop: 3 }}>
              <Text code ellipsis={{ tooltip: rec.rule_payload }} style={{ fontSize: 11, maxWidth: 136 }}>
                {rec.rule_payload}
              </Text>
            </div>
          )}
        </div>
      ),
    },
    {
      title: '出站链路',
      key: 'chains',
      width: 230,
      render: (_, rec) => {
        const reversed = [...(rec.chains || [])].reverse();
        if (!reversed.length) return <Tag>{rec.policy || '-'}</Tag>;
        const topPolicy = reversed[0];
        const rest = reversed.slice(1);
        return (
          <div style={{ lineHeight: 1.4 }}>
            <Space size={4} wrap>
              <Tag color={POLICY_COLORS[topPolicy] || 'blue'} style={{ marginRight: 0 }}>
                {topPolicy}
              </Tag>
              {rest.map((node, idx) => (
                <React.Fragment key={idx}>
                  <Text type="secondary" style={{ fontSize: 11 }}>→</Text>
                  <Tooltip title={node}>
                    <Tag style={{ marginRight: 0, maxWidth: 145, overflow: 'hidden', textOverflow: 'ellipsis', verticalAlign: 'middle' }}>
                      {node}
                    </Tag>
                  </Tooltip>
                </React.Fragment>
              ))}
            </Space>
          </div>
        );
      },
    },
    {
      title: '流量',
      key: 'traffic',
      width: 96,
      align: 'right',
      render: (_, rec) => (
        <div style={{ lineHeight: 1.35, fontVariantNumeric: 'tabular-nums' }}>
          <div style={{ fontSize: 12 }}>↓ {formatBytes(rec.download)}</div>
          <Text type="secondary" style={{ fontSize: 11 }}>↑ {formatBytes(rec.upload)}</Text>
        </div>
      ),
    },
    {
      title: '操作',
      key: 'action',
      width: 112,
      fixed: 'right',
      render: (_, rec) => {
        const targetHost = rec.host;
        const menuItems = targetHost
          ? [
              { key: 'DIRECT', label: '改为直连 (DIRECT)' },
              { key: 'Proxy', label: '改为代理 (Proxy)' },
              ...(regionPolicies.length > 0
                ? [
                    { type: 'divider' },
                    ...regionPolicies.map((rp) => ({ key: rp, label: `分流至 ${rp}` })),
                  ]
                : []),
              { type: 'divider' },
              { key: 'AI', label: '分流至 AI 组' },
              { key: 'REJECT', label: '拦截屏蔽 (REJECT)', danger: true },
            ]
          : [];
        return (
          <Space size={4}>
            {targetHost && onQuickAddRule && (
              <Dropdown
                trigger={['click']}
                menu={{
                  items: menuItems,
                  onClick: ({ key }) => onQuickAddRule(`- DOMAIN-SUFFIX,${targetHost},${key}`),
                }}
              >
                <Button size="small">
                  改分流 <DownOutlined style={{ fontSize: 10 }} />
                </Button>
              </Dropdown>
            )}
            {rec.active && (
              <Tooltip title="断开此活跃连接">
                <Button
                  size="small"
                  danger
                  type="text"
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
            <Statistic title="当前活跃连接" value={stats.active_count || 0} valueStyle={{ color: '#52c41a', fontSize: 22 }} />
          </Card>
        </Col>
        <Col xs={12} sm={6}>
          <Card size="small">
            <Statistic title="近期保留记录" value={stats.total || 0} suffix="/ 500" valueStyle={{ fontSize: 22 }} />
          </Card>
        </Col>
        <Col xs={12} sm={6}>
          <Card size="small">
            <Statistic title="活跃来源设备" value={stats.source_count || 0} suffix="台" valueStyle={{ fontSize: 22 }} />
          </Card>
        </Col>
        <Col xs={12} sm={6}>
          <Card size="small">
            <Statistic
              title="记录累计下行"
              value={formatBytes(stats.total_download || 0)}
              valueStyle={{ fontSize: 22 }}
            />
          </Card>
        </Col>
      </Row>

      <Card
        title={
          <Space>
            <SwapOutlined />
            <span>最近代理记录</span>
            <Text type="secondary" style={{ fontSize: 12, fontWeight: 400 }}>
              自动采集并留存最近 500 条
            </Text>
          </Space>
        }
        extra={
          <Space wrap>
            <Space size={6}>
              <Text type="secondary" style={{ fontSize: 12 }}>3秒自动刷新</Text>
              <Switch size="small" checked={autoRefresh} onChange={setAutoRefresh} />
            </Space>
            <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={() => fetchRecords(false)}>
              刷新
            </Button>
            <Popconfirm title="确认清空历史代理记录？" onConfirm={handleClear}>
              <Button size="small" icon={<ClearOutlined />}>
                清空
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
            style={{ width: 168 }}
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
          <Space size={6}>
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
          scroll={{ x: 1080 }}
          pagination={{ pageSize: 20, showSizeChanger: true, showTotal: (t) => `共 ${t} 条记录` }}
          locale={{ emptyText: '暂无代理记录（确认 slipstream-core 已运行且局域网有设备经过本机代理）' }}
        />
      </Card>
    </Space>
  );
}
