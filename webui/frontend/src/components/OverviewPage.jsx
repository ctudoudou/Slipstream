import React, { useState } from 'react';
import { Button, Card, Col, Descriptions, Popconfirm, Row, Space, Statistic, Tag, Typography, message } from 'antd';
import {
  CheckCircleOutlined,
  CloudDownloadOutlined,
  CloudSyncOutlined,
  CloseCircleOutlined,
  ReloadOutlined,
  RocketOutlined,
  SafetyCertificateOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import { apiRequest, formatDuration } from '../api';

const { Text } = Typography;

export default function OverviewPage({ status, onRefresh, onLog, onUnauthorized }) {
  const [busyKey, setBusyKey] = useState('');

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

  const core = status?.containers?.['slipstream-core'] || {};
  const ui = status?.containers?.['slipstream-ui'] || {};
  const coreHealthy = core.status === 'running' && (core.health === 'healthy' || core.health === 'n/a');
  const groups = status?.groups || {};
  const upd = status?.update_status;
  const hs = status?.health_state || {};

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Row gutter={[16, 16]}>
        <Col xs={24} sm={12} lg={6}>
          <Card size="small">
            <Statistic
              title="核心容器 (slipstream-core)"
              value={core.status || 'unknown'}
              valueStyle={{ color: coreHealthy ? '#52c41a' : '#ff4d4f', fontSize: 20 }}
              prefix={coreHealthy ? <CheckCircleOutlined /> : <CloseCircleOutlined />}
              suffix={core.health && core.health !== 'n/a' ? <Tag color={core.health === 'healthy' ? 'success' : 'warning'}>{core.health}</Tag> : null}
            />
          </Card>
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <Card size="small">
            <Statistic
              title="mihomo 内核版本"
              value={status?.mihomo_version || 'offline'}
              valueStyle={{ fontSize: 20 }}
              prefix={<RocketOutlined />}
            />
          </Card>
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <Card size="small">
            <Statistic
              title="主策略组 (Proxy)"
              value={groups.Proxy || (status?.subscription_configured ? '-' : '待配置直连')}
              valueStyle={{ fontSize: 20 }}
              prefix={<SafetyCertificateOutlined />}
            />
          </Card>
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <Card size="small">
            <Statistic
              title="历史配置备份"
              value={(status?.backups || []).length}
              suffix="份"
              valueStyle={{ fontSize: 20 }}
            />
          </Card>
        </Col>
      </Row>

      <Card
        title="快捷运维操作"
        extra={
          <Button icon={<ReloadOutlined />} onClick={onRefresh} size="small">
            刷新状态
          </Button>
        }
      >
        <Space wrap>
          <Button
            type="primary"
            icon={<CloudSyncOutlined />}
            loading={busyKey === 'sync'}
            onClick={() => runAction('sync', '/api/actions/update', {}, '同步订阅与规则集')}
          >
            立即同步订阅与规则集
          </Button>
          <Button
            icon={<SyncOutlined />}
            loading={busyKey === 'force'}
            onClick={() => runAction('force', '/api/actions/update', { force: true }, '强制热重载配置')}
          >
            强制热重载配置
          </Button>
          <Button
            icon={<RocketOutlined />}
            loading={busyKey === 'check'}
            onClick={() => runAction('check', '/api/actions/check-update', {}, '检查版本更新')}
          >
            检查版本更新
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
              {upd?.slipstream_has_update ? `立即更新至 ${upd.slipstream_latest}` : '一键更新程序'}
            </Button>
          </Popconfirm>
        </Space>
      </Card>

      <Row gutter={[16, 16]}>
        <Col xs={24} lg={12}>
          <Card title="当前策略组选路" size="small">
            {Object.keys(groups).length === 0 ? (
              <Text type="secondary">暂无活跃策略组数据（容器离线或尚未启动）。</Text>
            ) : (
              <Descriptions column={1} size="small" bordered>
                {Object.entries(groups).map(([k, v]) => (
                  <Descriptions.Item label={k} key={k}>
                    <Tag color={v === 'DIRECT' ? 'green' : 'blue'}>{v}</Tag>
                  </Descriptions.Item>
                ))}
              </Descriptions>
            )}
          </Card>
        </Col>

        <Col xs={24} lg={12}>
          <Card title="巡检与版本信息" size="small">
            <Descriptions column={1} size="small" bordered>
              <Descriptions.Item label="Slipstream 版本">
                <Tag color="geekblue">v{status?.version || '-'}</Tag>
                {upd?.slipstream_has_update && (
                  <Tag color="gold">新版本 {upd.slipstream_latest}</Tag>
                )}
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
              <Descriptions.Item label="最近更新检查">
                {upd?.checked_at || '尚未执行'}
              </Descriptions.Item>
            </Descriptions>
          </Card>
        </Col>
      </Row>
    </Space>
  );
}
