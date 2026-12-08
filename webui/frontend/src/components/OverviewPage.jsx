import React, { useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Col,
  Descriptions,
  List,
  Popconfirm,
  Row,
  Select,
  Space,
  Statistic,
  Tag,
  Typography,
  message,
} from 'antd';
import {
  ApiOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  CloudDownloadOutlined,
  CloudSyncOutlined,
  CloseCircleOutlined,
  HistoryOutlined,
  RadarChartOutlined,
  ReloadOutlined,
  RocketOutlined,
  SafetyCertificateOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import { apiRequest, formatDuration } from '../api';

const { Text } = Typography;

export default function OverviewPage({ status, onRefresh, onLog, onNavigate, onUnauthorized }) {
  const [busyKey, setBusyKey] = useState('');
  const [probeRes, setProbeRes] = useState(null);
  const [switchingGroup, setSwitchingGroup] = useState('');

  const runAction = async (key, path, body, label) => {
    setBusyKey(key);
    try {
      const res = await apiRequest(path, { method: 'POST', body, onUnauthorized });
      const elapsed = formatDuration(res.data.elapsed_ms);
      onLog(`${label}（用时 ${elapsed}）`, res.data.output || res.data.error || '完成', res.ok);
      if (res.ok) {
        message.success(`${label}成功（用时 ${elapsed}）`);
        await onRefresh();
      } else {
        message.error(`${label}失败，请查看执行日志`);
      }
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setBusyKey('');
    }
  };

  const handleProbe = async () => {
    setBusyKey('probe');
    try {
      const res = await apiRequest('/api/actions/probe', { method: 'POST', body: {}, onUnauthorized });
      if (res.ok) {
        setProbeRes(res.data);
      }
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setBusyKey('');
    }
  };

  const handleSelectProxy = async (group, name) => {
    setSwitchingGroup(group);
    try {
      const res = await apiRequest('/api/clash/select', {
        method: 'POST',
        body: { group, name },
        onUnauthorized,
      });
      if (res.ok) {
        message.success(`${group} 已切换至 ${name}`);
        await onRefresh();
      } else {
        message.error(`切换 ${group} 失败`);
      }
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setSwitchingGroup('');
    }
  };

  const core = status?.containers?.['slipstream-core'] || {};
  const ui = status?.containers?.['slipstream-ui'] || {};
  const coreHealthy = core.status === 'running' && (core.health === 'healthy' || core.health === 'n/a');
  const groups = status?.groups || {};
  const groupDetails = status?.group_details || {};
  const upd = status?.update_status;
  const hs = status?.health_state || {};
  const auditLogs = status?.audit_logs || [];

  const selectorGroups = Object.entries(groupDetails).filter(([, info]) => info.type === 'Selector' && (info.all || []).length > 0);

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Row gutter={[16, 16]}>
        <Col xs={24} sm={12} lg={6}>
          <Card size="small" className="slipstream-card-soft">
            <Statistic
              title="核心容器 (slipstream-core)"
              value={core.status || 'unknown'}
              valueStyle={{ color: coreHealthy ? '#52c41a' : '#ff4d4f', fontSize: 20 }}
              prefix={coreHealthy ? <CheckCircleOutlined /> : <CloseCircleOutlined />}
              suffix={
                core.health && core.health !== 'n/a' ? (
                  <Tag color={core.health === 'healthy' ? 'success' : 'warning'}>{core.health}</Tag>
                ) : null
              }
            />
          </Card>
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <Card
            size="small"
            className="slipstream-card-soft"
            hoverable
            onClick={() => onNavigate && onNavigate('sub')}
          >
            <Statistic
              title="已启用机场"
              value={status?.subscription_count ?? 0}
              suffix={`/ ${status?.subscription_total ?? 0}`}
              valueStyle={{ fontSize: 20 }}
              prefix={<ApiOutlined />}
            />
          </Card>
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <Card size="small" className="slipstream-card-soft">
            <Statistic
              title="主策略组 (Proxy)"
              value={groups.Proxy || (status?.subscription_configured ? '-' : '待配置直连')}
              valueStyle={{ fontSize: 20 }}
              prefix={<SafetyCertificateOutlined />}
            />
          </Card>
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <Card
            size="small"
            className="slipstream-card-soft"
            hoverable
            onClick={() => onNavigate && onNavigate('backups')}
          >
            <Statistic
              title="历史配置备份"
              value={(status?.backups || []).length}
              suffix="份"
              valueStyle={{ fontSize: 20 }}
              prefix={<HistoryOutlined />}
            />
          </Card>
        </Col>
      </Row>

      <Card
        className="slipstream-card-soft"
        title="快捷运维与实时连通性诊断"
        extra={
          <Button icon={<ReloadOutlined />} onClick={onRefresh} size="small">
            刷新状态
          </Button>
        }
      >
        <Space wrap>
          <Button
            type="primary"
            icon={<RadarChartOutlined />}
            loading={busyKey === 'probe'}
            onClick={handleProbe}
          >
            一键连通性拨测
          </Button>
          <Button
            icon={<CloudSyncOutlined />}
            loading={busyKey === 'sync'}
            onClick={() => runAction('sync', '/api/actions/update', {}, '同步订阅与规则集')}
          >
            同步订阅与规则集
          </Button>
          <Button
            icon={<SyncOutlined />}
            loading={busyKey === 'force'}
            onClick={() => runAction('force', '/api/actions/update', { force: true }, '强制热重载配置')}
          >
            强制热重载
          </Button>
          <Button
            icon={<RocketOutlined />}
            loading={busyKey === 'check'}
            onClick={() => runAction('check', '/api/actions/check-update', {}, '检查版本更新')}
          >
            检查更新
          </Button>
          <Popconfirm
            title="确认立即更新 Slipstream 到最新版本？"
            description="更新会保留 .env、SQLite 数据库与自定义规则，完成后自动重启管理控制台。"
            okText="开始更新"
            cancelText="取消"
            onConfirm={() => runAction('self-update', '/api/actions/self-update', {}, '一键自更新 Slipstream')}
          >
            <Button
              type={upd?.slipstream_has_update ? 'primary' : 'default'}
              icon={<CloudDownloadOutlined />}
              loading={busyKey === 'self-update'}
            >
              {upd?.slipstream_has_update ? `更新至 ${upd.slipstream_latest}` : '一键更新程序'}
            </Button>
          </Popconfirm>
        </Space>

        {probeRes && (
          <Row gutter={[12, 12]} style={{ marginTop: 14 }}>
            <Col xs={24} md={12}>
              <Alert
                type={probeRes.dns?.ok ? 'success' : 'error'}
                showIcon
                message={
                  <Space>
                    <span>本地 DNS (127.0.0.1:53)</span>
                    <Tag icon={<ClockCircleOutlined />} color={probeRes.dns?.ok ? 'green' : 'red'}>
                      {formatDuration(probeRes.dns?.elapsed_ms)}
                    </Tag>
                  </Space>
                }
                description={
                  probeRes.dns?.ok
                    ? `qq.com → ${(probeRes.dns.answers || []).join(', ')}`
                    : probeRes.dns?.error || '解析失败'
                }
              />
            </Col>
            <Col xs={24} md={12}>
              <Alert
                type={probeRes.proxy?.ok ? 'success' : 'warning'}
                showIcon
                message={
                  <Space>
                    <span>海外代理出站 (Cloudflare 204)</span>
                    <Tag icon={<ClockCircleOutlined />} color={probeRes.proxy?.ok ? 'green' : 'orange'}>
                      {formatDuration(probeRes.proxy?.elapsed_ms)}
                    </Tag>
                    <Tag>HTTP {probeRes.proxy?.http_code}</Tag>
                  </Space>
                }
                description={
                  probeRes.proxy?.ok
                    ? '海外透明代理链路畅通'
                    : '未返回 HTTP 204（请检查机场订阅是否已生效或节点可用性）'
                }
              />
            </Col>
          </Row>
        )}
      </Card>

      <Row gutter={[16, 16]}>
        <Col xs={24} lg={12}>
          <Card title="策略组快捷切换" size="small" className="slipstream-card-soft">
            {selectorGroups.length === 0 ? (
              <Text type="secondary">暂无可切换的 Selector 策略组（容器离线或尚未配置机场）。</Text>
            ) : (
              <Descriptions column={1} size="small" bordered>
                {selectorGroups.map(([grp, info]) => (
                  <Descriptions.Item label={<Text strong>{grp}</Text>} key={grp}>
                    <Select
                      size="small"
                      style={{ width: '100%' }}
                      value={info.now}
                      loading={switchingGroup === grp}
                      options={(info.all || []).map((opt) => ({ value: opt, label: opt }))}
                      onChange={(val) => handleSelectProxy(grp, val)}
                    />
                  </Descriptions.Item>
                ))}
              </Descriptions>
            )}
          </Card>
        </Col>

        <Col xs={24} lg={12}>
          <Space direction="vertical" size={16} style={{ width: '100%' }}>
            <Card title="系统与巡检状态" size="small" className="slipstream-card-soft">
              <Descriptions column={1} size="small" bordered>
                <Descriptions.Item label="Slipstream 版本">
                  <Tag color="geekblue">v{status?.version || '-'}</Tag>
                  {upd?.slipstream_has_update && <Tag color="gold">新版本 {upd.slipstream_latest}</Tag>}
                </Descriptions.Item>
                <Descriptions.Item label="mihomo 镜像">
                  <Text code>{status?.mihomo_image || '-'}</Text>
                  {upd?.mihomo_has_update && (
                    <Tag color="gold" style={{ marginLeft: 8 }}>最新 {upd.mihomo_latest}</Tag>
                  )}
                </Descriptions.Item>
                <Descriptions.Item label="metacubexd 容器">
                  <Tag color={ui.status === 'running' ? 'success' : 'default'}>{ui.status || '-'}</Tag>
                </Descriptions.Item>
                <Descriptions.Item label="健康巡检计数">
                  DNS 失败: {hs.DNS_FAIL_COUNT || '0'} 次 ｜ 代理失败: {hs.PROXY_FAIL_COUNT || '0'} 次
                </Descriptions.Item>
                <Descriptions.Item label="最近更新检查">{upd?.checked_at || '尚未执行'}</Descriptions.Item>
              </Descriptions>
            </Card>

            <Card title="近期操作审计记录" size="small" className="slipstream-card-soft">
              <List
                size="small"
                dataSource={auditLogs.slice(0, 6)}
                locale={{ emptyText: '暂无操作记录' }}
                renderItem={(item) => (
                  <List.Item
                    style={{ padding: '6px 0' }}
                    actions={[
                      <Button
                        key="view"
                        type="link"
                        size="small"
                        onClick={() => onLog(`${item.action} (${item.created_at})`, item.output, item.ok)}
                      >
                        详情
                      </Button>,
                    ]}
                  >
                    <Space size={6} wrap>
                      <Tag color={item.ok ? 'success' : 'error'} style={{ margin: 0 }}>
                        {item.ok ? '成功' : '失败'}
                      </Tag>
                      <Text strong style={{ fontSize: 12 }}>{item.action}</Text>
                      {item.elapsed_ms > 0 && (
                        <Text type="secondary" style={{ fontSize: 11 }}>{formatDuration(item.elapsed_ms)}</Text>
                      )}
                      <Text type="secondary" style={{ fontSize: 11 }}>{item.created_at}</Text>
                    </Space>
                  </List.Item>
                )}
              />
            </Card>
          </Space>
        </Col>
      </Row>
    </Space>
  );
}
