import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Col,
  Empty,
  Input,
  Popconfirm,
  Progress,
  Row,
  Space,
  Statistic,
  Table,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd';
import {
  CheckCircleOutlined,
  CompassOutlined,
  DeleteOutlined,
  PlusOutlined,
  ReloadOutlined,
  RocketOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { apiRequest } from '../api';

const { Text } = Typography;

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = n;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export default function SmartRoutePage({ active, onApplied, onLog, onUnauthorized }) {
  const [loading, setLoading] = useState(false);
  const [racingAll, setRacingAll] = useState(false);
  const [racingDomain, setRacingDomain] = useState('');
  const [applying, setApplying] = useState(false);
  const [data, setData] = useState({ domains: [], recommendations: [], discovered: [] });

  const [newDomain, setNewDomain] = useState('');
  const [newNote, setNewNote] = useState('');
  const [adding, setAdding] = useState(false);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiRequest('/api/smart/overview', { onUnauthorized });
      if (res.ok) {
        setData({
          domains: res.data.domains || [],
          recommendations: res.data.recommendations || [],
          discovered: res.data.discovered || [],
        });
      }
    } catch (_) {
      // handled
    } finally {
      setLoading(false);
    }
  }, [onUnauthorized]);

  useEffect(() => {
    if (active) loadOverview();
  }, [active, loadOverview]);

  const handleAddDomain = async (domArg, noteArg = '') => {
    const dom = (domArg !== undefined ? domArg : newDomain).trim();
    const note = (domArg !== undefined ? noteArg : newNote).trim();
    if (!dom) {
      message.warning('请输入要观测的域名，例如 github.com');
      return;
    }
    setAdding(true);
    try {
      const res = await apiRequest('/api/smart/domains', {
        method: 'POST',
        body: { domain: dom, note },
        onUnauthorized,
      });
      if (res.ok) {
        message.success(`已加入竞速观测池：${res.data.domain}`);
        if (domArg === undefined) {
          setNewDomain('');
          setNewNote('');
        }
        await loadOverview();
      } else {
        message.error(res.data?.error || '添加失败');
      }
    } catch (_) {
      // handled
    } finally {
      setAdding(false);
    }
  };

  const handleDeleteDomain = async (domain) => {
    try {
      const res = await apiRequest(`/api/smart/domains/${encodeURIComponent(domain)}`, {
        method: 'DELETE',
        onUnauthorized,
      });
      if (res.ok) {
        message.success(`已移出观测池：${domain}`);
        await loadOverview();
      }
    } catch (_) {
      // handled
    }
  };

  const handleRace = async (domain = '') => {
    if (domain) {
      setRacingDomain(domain);
    } else {
      setRacingAll(true);
    }
    try {
      const res = await apiRequest('/api/smart/race', {
        method: 'POST',
        body: domain ? { domain } : {},
        onUnauthorized,
      });
      if (res.ok) {
        const ms = res.data?.elapsed_ms ? `（耗时 ${(res.data.elapsed_ms / 1000).toFixed(1)}s）` : '';
        message.success(
          `竞速完成：探测 ${res.data?.probed || 0} 次，覆盖路径 ${(res.data?.paths || []).join(' / ')}${ms}`
        );
        await loadOverview();
      } else {
        message.error(res.data?.error || '竞速探测失败');
      }
    } catch (_) {
      // handled
    } finally {
      setRacingAll(false);
      setRacingDomain('');
    }
  };

  const handleApply = async (items, label) => {
    if (!items || items.length === 0) return;
    setApplying(true);
    try {
      const res = await apiRequest('/api/smart/apply', {
        method: 'POST',
        body: {
          items: items.map((x) => ({
            domain: x.domain,
            policy: x.recommended_policy || x.policy,
          })),
        },
        onUnauthorized,
      });
      const ok = res.ok && res.data?.ok;
      if (ok) {
        message.success(`已采纳 ${items.length} 条智能分流建议并热重载生效`);
        if (onApplied) await onApplied();
        await loadOverview();
      } else {
        message.error(res.data?.error || '应用优化规则失败，请查看执行日志');
      }
      if (onLog && res.data?.output) {
        onLog(label || '智能竞速规则一键应用', res.data.output, ok);
      }
    } catch (_) {
      // handled
    } finally {
      setApplying(false);
    }
  };

  const domains = data.domains || [];
  const recommendations = data.recommendations || [];
  const discovered = data.discovered || [];

  const directRecommendCount = domains.filter((d) => d.needs_proxy === false).length;
  const proxyRecommendCount = domains.filter((d) => d.needs_proxy === true).length;

  const columns = [
    {
      title: '观测域名',
      dataIndex: 'domain',
      key: 'domain',
      width: 220,
      render: (dom, row) => (
        <Space direction="vertical" size={0}>
          <Text strong code>{dom}</Text>
          {row.note ? (
            <Text type="secondary" style={{ fontSize: 12 }}>
              {row.note}
            </Text>
          ) : null}
        </Space>
      ),
    },
    {
      title: '直连表现 (DIRECT)',
      key: 'direct',
      width: 170,
      render: (_, row) => {
        const d = row.direct;
        if (!d) return <Text type="secondary">未探测</Text>;
        const ok = d.success_rate >= 90;
        return (
          <Space direction="vertical" size={0}>
            <Space size={6}>
              <Tag color={ok ? 'success' : d.success_rate > 0 ? 'warning' : 'error'}>
                {d.success_rate}% 可用
              </Tag>
              <Text strong>{d.avg_ttfb_ms ? `${d.avg_ttfb_ms} ms` : '超时'}</Text>
            </Space>
            <Text type="secondary" style={{ fontSize: 11 }}>
              评分 {d.score} · 样本 {d.samples}
            </Text>
          </Space>
        );
      },
    },
    {
      title: '最优代理路径',
      key: 'best_proxy',
      width: 200,
      render: (_, row) => {
        const p = row.best_proxy;
        if (!p) return <Text type="secondary">无可用代理样本</Text>;
        return (
          <Space direction="vertical" size={0}>
            <Space size={6}>
              <Tag color="blue">{p.path}</Tag>
              <Text strong>{p.avg_ttfb_ms ? `${p.avg_ttfb_ms} ms` : '-'}</Text>
            </Space>
            <Text type="secondary" style={{ fontSize: 11 }}>
              可用率 {p.success_rate}% · 评分 {p.score}
            </Text>
          </Space>
        );
      },
    },
    {
      title: '现行规则 → 模型结论',
      key: 'verdict',
      render: (_, row) => (
        <Space direction="vertical" size={4}>
          <Space wrap size={6}>
            <Tag>{row.current_policy || '未知'}</Tag>
            <Text type="secondary">→</Text>
            {row.needs_proxy === false ? (
              <Tag color="green" icon={<CheckCircleOutlined />}>
                无需机场 · 推荐 DIRECT
              </Tag>
            ) : row.needs_proxy === true ? (
              <Tag color="geekblue" icon={<RocketOutlined />}>
                建议走 {row.recommended_policy}
              </Tag>
            ) : (
              <Tag>待竞速</Tag>
            )}
            {row.can_optimize && <Tag color="orange">可优化</Tag>}
          </Space>
          <Text type="secondary" style={{ fontSize: 12 }}>
            {row.reason}
          </Text>
        </Space>
      ),
    },
    {
      title: '近期流量',
      dataIndex: 'recent_bytes',
      key: 'recent_bytes',
      width: 100,
      render: (val) => <Text type="secondary">{formatBytes(val)}</Text>,
    },
    {
      title: '操作',
      key: 'actions',
      width: 190,
      render: (_, row) => (
        <Space size={4}>
          <Button
            size="small"
            icon={<ThunderboltOutlined />}
            loading={racingDomain === row.domain}
            disabled={racingAll}
            onClick={() => handleRace(row.domain)}
          >
            竞速
          </Button>
          {row.can_optimize && (
            <Button
              size="small"
              type="primary"
              loading={applying}
              onClick={() => handleApply([row], `采纳智能建议: ${row.domain} → ${row.recommended_policy}`)}
            >
              采纳
            </Button>
          )}
          <Popconfirm
            title={`确定移出 ${row.domain}？`}
            onConfirm={() => handleDeleteDomain(row.domain)}
            okText="移出"
            cancelText="取消"
          >
            <Button size="small" danger type="text" icon={<DeleteOutlined />} />
          </Popconfirm>
        </Space>
      ),
    },
  ];

  const expandedRowRender = (row) => {
    const paths = row.paths || [];
    if (!paths.length) {
      return <Text type="secondary">尚无该域名的多路径探测记录，请点击「竞速」触发实测。</Text>;
    }
    return (
      <Table
        size="small"
        pagination={false}
        rowKey="path"
        dataSource={paths}
        columns={[
          {
            title: '出站路径',
            dataIndex: 'path',
            render: (p) => (
              <Tag color={p === 'DIRECT' ? 'green' : 'blue'}>{p === 'DIRECT' ? 'DIRECT (本地直连)' : p}</Tag>
            ),
          },
          { title: '探测样本', dataIndex: 'samples', width: 90 },
          {
            title: '可用率',
            dataIndex: 'success_rate',
            width: 100,
            render: (v) => <Text type={v >= 90 ? 'success' : v > 0 ? 'warning' : 'danger'}>{v}%</Text>,
          },
          {
            title: '平均 TTFB',
            dataIndex: 'avg_ttfb_ms',
            width: 110,
            render: (v) => (v ? `${v} ms` : '超时'),
          },
          {
            title: '抖动 (Jitter)',
            dataIndex: 'jitter_ms',
            width: 110,
            render: (v) => `${v || 0} ms`,
          },
          {
            title: '成本感知评分',
            dataIndex: 'score',
            width: 180,
            render: (s) => (
              <Progress
                percent={Math.round(s)}
                size="small"
                status={s >= 70 ? 'success' : s > 0 ? 'normal' : 'exception'}
                format={() => `${s} 分`}
              />
            ),
          },
          { title: '最近探测', dataIndex: 'last_probed_at', width: 170 },
        ]}
      />
    );
  };

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Row gutter={[16, 16]}>
        <Col xs={12} md={6}>
          <Card size="small" className="slipstream-card-soft">
            <Statistic title="观测域名池" value={domains.length} suffix="个" />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small" className="slipstream-card-soft">
            <Statistic
              title="待采纳优化建议"
              value={recommendations.length}
              suffix="条"
              valueStyle={{ color: recommendations.length > 0 ? '#fa8c16' : undefined }}
            />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small" className="slipstream-card-soft">
            <Statistic
              title="推荐直连（免机场）"
              value={directRecommendCount}
              suffix="个"
              valueStyle={{ color: '#52c41a' }}
            />
          </Card>
        </Col>
        <Col xs={12} md={6}>
          <Card size="small" className="slipstream-card-soft">
            <Statistic
              title="推荐经代理转发"
              value={proxyRecommendCount}
              suffix="个"
              valueStyle={{ color: '#1677ff' }}
            />
          </Card>
        </Col>
      </Row>

      <Alert
        type="info"
        showIcon
        icon={<CompassOutlined />}
        message="成本感知路径竞速模型（省流优先）"
        description="系统会对灰区域名并发实测「本地直连 (DIRECT)」与「各已启用区域代理组」的真实 HTTPS TTFB 与可用率，按综合公式 Score = 100×可用率 − (TTFB + 成本惩罚)/8 − 抖动/12 打分（DIRECT 成本惩罚 0ms，代理路径附加 35ms 省流门槛）。若直连可用率 ≥ 90% 且评分不低于代理，即判定「无需机场」以节省机场流量。"
      />

      {recommendations.length > 0 && (
        <Card
          className="slipstream-card-soft"
          title={
            <Space>
              <ThunderboltOutlined style={{ color: '#fa8c16' }} />
              <span>智能分流优化建议（{recommendations.length} 条可立即优化）</span>
            </Space>
          }
          extra={
            <Button
              type="primary"
              loading={applying}
              icon={<CheckCircleOutlined />}
              onClick={() => handleApply(recommendations, '一键采纳全部智能分流建议')}
            >
              全部一键采纳并热重载
            </Button>
          }
        >
          <Space direction="vertical" size={10} style={{ width: '100%' }}>
            {recommendations.map((item) => (
              <div
                key={item.domain}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 10,
                  padding: '10px 12px',
                  borderRadius: 8,
                  border: '1px solid rgba(250, 140, 22, 0.25)',
                  background: 'rgba(250, 140, 22, 0.04)',
                }}
              >
                <Space direction="vertical" size={2}>
                  <Space wrap size={8}>
                    <Text strong code>{item.domain}</Text>
                    <Tag>{item.current_policy}</Tag>
                    <Text type="secondary">→</Text>
                    <Tag color={item.recommended_policy === 'DIRECT' ? 'green' : 'blue'}>
                      {item.recommended_policy}
                    </Tag>
                    {item.recent_bytes > 0 && (
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        近期流量 {formatBytes(item.recent_bytes)}
                      </Text>
                    )}
                  </Space>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {item.reason}
                  </Text>
                </Space>
                <Button
                  size="small"
                  type="primary"
                  loading={applying}
                  onClick={() => handleApply([item], `采纳建议: ${item.domain} → ${item.recommended_policy}`)}
                >
                  采纳此建议
                </Button>
              </div>
            ))}
          </Space>
        </Card>
      )}

      <Card
        className="slipstream-card-soft"
        title="多路径竞速观测池"
        extra={
          <Space wrap>
            <Input
              size="small"
              placeholder="新增域名（如 docker.io）"
              value={newDomain}
              onChange={(e) => setNewDomain(e.target.value)}
              onPressEnter={() => handleAddDomain()}
              style={{ width: 180 }}
            />
            <Input
              size="small"
              placeholder="备注（可选）"
              value={newNote}
              onChange={(e) => setNewNote(e.target.value)}
              onPressEnter={() => handleAddDomain()}
              style={{ width: 130 }}
            />
            <Button size="small" icon={<PlusOutlined />} loading={adding} onClick={() => handleAddDomain()}>
              加入观测
            </Button>
            <Button
              size="small"
              type="primary"
              icon={<ThunderboltOutlined />}
              loading={racingAll}
              onClick={() => handleRace('')}
            >
              全量多路径竞速
            </Button>
            <Button size="small" icon={<ReloadOutlined />} loading={loading} onClick={loadOverview}>
              刷新
            </Button>
          </Space>
        }
      >
        <Table
          size="middle"
          rowKey="domain"
          loading={loading}
          dataSource={domains}
          columns={columns}
          pagination={false}
          scroll={{ x: 960 }}
          expandable={{
            expandedRowRender,
            rowExpandable: (row) => (row.paths || []).length > 0,
          }}
        />
      </Card>

      <Card
        className="slipstream-card-soft"
        title="高频灰区域名自动发现（来自近期代理记录）"
        extra={<Text type="secondary" style={{ fontSize: 12 }}>一键加入观测池即可参与直连 vs 代理竞速</Text>}
      >
        {discovered.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无新的高频未观测域名" />
        ) : (
          <Row gutter={[12, 12]}>
            {discovered.map((d) => (
              <Col xs={24} sm={12} md={8} lg={6} key={d.domain}>
                <Card size="small" bodyStyle={{ padding: '10px 12px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <div style={{ minWidth: 0 }}>
                      <Tooltip title={d.domain}>
                        <Text strong ellipsis style={{ display: 'block', maxWidth: 160 }}>
                          {d.domain}
                        </Text>
                      </Tooltip>
                      <Text type="secondary" style={{ fontSize: 11 }}>
                        {d.count} 次连接 · {formatBytes(d.bytes)} · {d.policy || '-'}
                      </Text>
                    </div>
                    <Button
                      size="small"
                      type="link"
                      icon={<PlusOutlined />}
                      onClick={() => handleAddDomain(d.domain, '高频自动发现')}
                    >
                      观测
                    </Button>
                  </div>
                </Card>
              </Col>
            ))}
          </Row>
        )}
      </Card>
    </Space>
  );
}
