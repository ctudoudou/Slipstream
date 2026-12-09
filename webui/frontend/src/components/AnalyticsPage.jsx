import React, { useCallback, useEffect, useState } from 'react';
import {
  Button,
  Card,
  Col,
  Progress,
  Row,
  Segmented,
  Space,
  Statistic,
  Table,
  Tag,
  Typography,
} from 'antd';
import {
  CloudServerOutlined,
  GlobalOutlined,
  LaptopOutlined,
  PieChartOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import { apiRequest, formatBytes } from '../api';

const { Text } = Typography;

const PROVIDER_COLORS = {
  Google: '#4285f4',
  YouTube: '#ff0000',
  Apple: '#64748b',
  'AI 服务 (OpenAI/Claude)': '#8b5cf6',
  GitHub: '#334155',
  Telegram: '#0ea5e9',
  Netflix: '#e50914',
  Microsoft: '#0284c7',
  '腾讯 / 微信': '#22c55e',
  Bilibili: '#fb7299',
  '字节跳动 / 抖音': '#14b8a6',
  '阿里 / 淘宝': '#f97316',
  Cloudflare: '#f59e0b',
};

const POLICY_COLORS = {
  DIRECT: 'green',
  Proxy: 'blue',
  AI: 'purple',
  REJECT: 'red',
};

export default function AnalyticsPage({ active, onUnauthorized }) {
  const [hours, setHours] = useState(24);
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState({
    summary: { total_upload: 0, total_download: 0, total_bytes: 0, direct_bytes: 0, proxy_bytes: 0, connection_count: 0, active_count: 0, device_count: 0 },
    providers: [],
    sites: [],
    devices: [],
    policies: [],
    nodes: [],
  });

  const loadAnalytics = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest(`/api/analytics?hours=${hours}`, { onUnauthorized });
      if (res.ok) setData(res.data);
    } catch (_) {
      // handled in apiRequest
    } finally {
      setLoading(false);
    }
  }, [hours, onUnauthorized]);

  useEffect(() => {
    if (active) {
      loadAnalytics();
    }
  }, [active, loadAnalytics]);

  const s = data.summary || {};
  const totalBytes = s.total_bytes || 0;
  const proxyPct = totalBytes > 0 ? Math.round(((s.proxy_bytes || 0) / totalBytes) * 100) : 0;
  const directPct = totalBytes > 0 ? 100 - proxyPct : 0;

  const siteColumns = [
    {
      title: '网站 / 根域名',
      dataIndex: 'name',
      key: 'name',
      render: (name) => <Text strong>{name}</Text>,
    },
    {
      title: '归属服务商',
      dataIndex: 'provider',
      key: 'provider',
      width: 165,
      render: (p) => <Tag color={PROVIDER_COLORS[p] || 'default'}>{p}</Tag>,
    },
    {
      title: '主要策略',
      dataIndex: 'policy',
      key: 'policy',
      width: 100,
      render: (pol) => <Tag color={POLICY_COLORS[pol] || 'blue'}>{pol}</Tag>,
    },
    {
      title: '连接数',
      dataIndex: 'count',
      key: 'count',
      width: 80,
      align: 'right',
    },
    {
      title: '总流量 / 占比',
      key: 'total',
      width: 210,
      render: (_, rec) => {
        const pct = totalBytes > 0 ? Math.round((rec.total / totalBytes) * 100) : 0;
        return (
          <Space direction="vertical" size={0} style={{ width: '100%' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
              <Text strong>{formatBytes(rec.total)}</Text>
              <Text type="secondary">↓{formatBytes(rec.download)} ↑{formatBytes(rec.upload)}</Text>
            </div>
            <Progress percent={pct} size="small" showInfo={false} strokeColor="#1677ff" />
          </Space>
        );
      },
    },
  ];

  const deviceColumns = [
    {
      title: '来源设备',
      dataIndex: 'name',
      key: 'name',
      render: (ip, rec) => (
        <Space size={6} wrap>
          {rec.alias && <Text strong>{rec.alias}</Text>}
          <Tag color="cyan" style={{ margin: 0 }}>{ip}</Tag>
        </Space>
      ),
    },
    { title: '连接数', dataIndex: 'count', key: 'count', width: 76, align: 'right' },
    {
      title: '代理占比',
      key: 'proxy_ratio',
      width: 120,
      render: (_, rec) => {
        const pct = rec.total > 0 ? Math.round(((rec.proxy_bytes || 0) / rec.total) * 100) : 0;
        return <Progress percent={pct} size="small" />;
      },
    },
    {
      title: '总流量',
      dataIndex: 'total',
      key: 'total',
      width: 100,
      align: 'right',
      render: (v) => <Text strong>{formatBytes(v)}</Text>,
    },
  ];

  const nodeColumns = [
    {
      title: '出站节点 / 通道',
      dataIndex: 'name',
      key: 'name',
      ellipsis: true,
      render: (n) => <Text strong>{n}</Text>,
    },
    {
      title: '策略',
      dataIndex: 'policy',
      key: 'policy',
      width: 90,
      render: (p) => <Tag color={POLICY_COLORS[p] || 'blue'}>{p}</Tag>,
    },
    { title: '连接数', dataIndex: 'count', key: 'count', width: 74, align: 'right' },
    {
      title: '流量',
      dataIndex: 'total',
      key: 'total',
      width: 100,
      align: 'right',
      render: (v) => <Text strong>{formatBytes(v)}</Text>,
    },
  ];

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card
        size="small"
        className="slipstream-card-soft"
        bodyStyle={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}
      >
        <Space>
          <PieChartOutlined style={{ color: '#1677ff', fontSize: 16 }} />
          <Text strong>统计时间范围</Text>
          <Segmented
            value={hours}
            onChange={(val) => setHours(val)}
            options={[
              { label: '最近 1 小时', value: 1 },
              { label: '最近 24 小时', value: 24 },
              { label: '全部留存记录', value: 0 },
            ]}
          />
        </Space>
        <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={loadAnalytics}>
          刷新统计
        </Button>
      </Card>

      <Row gutter={[16, 16]}>
        <Col xs={24} sm={12} lg={6}>
          <Card size="small" className="slipstream-card-soft">
            <Statistic title="统计总流量" value={formatBytes(totalBytes)} valueStyle={{ fontSize: 22 }} />
            <Text type="secondary" style={{ fontSize: 12 }}>
              ↓ {formatBytes(s.total_download)} ｜ ↑ {formatBytes(s.total_upload)}
            </Text>
          </Card>
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <Card size="small" className="slipstream-card-soft">
            <Statistic title="代理出站流量" value={formatBytes(s.proxy_bytes)} suffix={`(${proxyPct}%)`} valueStyle={{ color: '#1677ff', fontSize: 22 }} />
            <Progress percent={proxyPct} size="small" showInfo={false} strokeColor="#1677ff" />
          </Card>
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <Card size="small" className="slipstream-card-soft">
            <Statistic title="直连放行流量" value={formatBytes(s.direct_bytes)} suffix={`(${directPct}%)`} valueStyle={{ color: '#52c41a', fontSize: 22 }} />
            <Progress percent={directPct} size="small" showInfo={false} strokeColor="#52c41a" />
          </Card>
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <Card size="small" className="slipstream-card-soft">
            <Statistic title="采样连接 / 设备" value={s.connection_count || 0} suffix={`条 / ${s.device_count || 0} 台`} valueStyle={{ fontSize: 22 }} />
            <Text type="secondary" style={{ fontSize: 12 }}>当前活跃连接 {s.active_count || 0} 条</Text>
          </Card>
        </Col>
      </Row>

      <Row gutter={[16, 16]}>
        <Col xs={24} lg={12}>
          <Card
            size="small"
            className="slipstream-card-soft"
            title={
              <Space>
                <CloudServerOutlined />
                <span>服务商流量分布（Google / Apple / AI / 微信等）</span>
              </Space>
            }
          >
            {(data.providers || []).length === 0 ? (
              <Text type="secondary">暂无统计数据。</Text>
            ) : (
              <Space direction="vertical" size={12} style={{ width: '100%' }}>
                {data.providers.map((item) => {
                  const pct = totalBytes > 0 ? Math.round((item.total / totalBytes) * 100) : 0;
                  const color = PROVIDER_COLORS[item.name] || '#1677ff';
                  return (
                    <div key={item.name}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                        <Space size={6}>
                          <Tag color={color} style={{ margin: 0 }}>{item.name}</Tag>
                          <Text type="secondary" style={{ fontSize: 12 }}>{item.count} 次连接</Text>
                        </Space>
                        <Text strong style={{ fontSize: 13 }}>
                          {formatBytes(item.total)} <Text type="secondary" style={{ fontWeight: 400 }}>({pct}%)</Text>
                        </Text>
                      </div>
                      <Progress percent={Math.max(pct, item.total > 0 ? 2 : 0)} size="small" showInfo={false} strokeColor={color} />
                    </div>
                  );
                })}
              </Space>
            )}
          </Card>
        </Col>

        <Col xs={24} lg={12}>
          <Space direction="vertical" size={16} style={{ width: '100%' }}>
            <Card
              size="small"
              className="slipstream-card-soft"
              title={
                <Space>
                  <LaptopOutlined />
                  <span>局域网设备流量排行</span>
                </Space>
              }
            >
              <Table
                rowKey="name"
                size="small"
                columns={deviceColumns}
                dataSource={data.devices || []}
                pagination={false}
                locale={{ emptyText: '暂无设备数据' }}
              />
            </Card>

            <Card
              size="small"
              className="slipstream-card-soft"
              title="出站节点 / 通道流量负载"
            >
              <Table
                rowKey="name"
                size="small"
                columns={nodeColumns}
                dataSource={(data.nodes || []).slice(0, 8)}
                pagination={false}
                locale={{ emptyText: '暂无节点流量数据' }}
              />
            </Card>
          </Space>
        </Col>
      </Row>

      <Card
        size="small"
        className="slipstream-card-soft"
        title={
          <Space>
            <GlobalOutlined />
            <span>Top 20 网站 / 域名流量排行</span>
          </Space>
        }
      >
        <Table
          rowKey="name"
          size="small"
          loading={loading}
          columns={siteColumns}
          dataSource={data.sites || []}
          pagination={false}
          locale={{ emptyText: '暂无网站流量记录' }}
        />
      </Card>
    </Space>
  );
}
