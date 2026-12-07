import React, { useState } from 'react';
import { Button, Card, Popconfirm, Table, Tag, Typography, message } from 'antd';
import { HistoryOutlined, RollbackOutlined } from '@ant-design/icons';
import { apiRequest, formatBytes, formatDuration } from '../api';

const { Text } = Typography;

export default function BackupsPage({ backups, onRolledBack, onLog, onUnauthorized }) {
  const [busyName, setBusyName] = useState('');

  const handleRollback = async (name) => {
    setBusyName(name);
    try {
      const res = await apiRequest('/api/actions/rollback', {
        method: 'POST',
        body: { target: name },
        onUnauthorized,
      });
      const elapsed = formatDuration(res.data.elapsed_ms);
      onLog(`回滚至 ${name}（用时 ${elapsed}）`, res.data.output || res.data.error || '完成', res.ok);
      if (res.ok) {
        message.success(`已回滚至 ${name}（用时 ${elapsed}）`);
        await onRolledBack();
      } else {
        message.error('回滚失败，请查看执行日志');
      }
    } catch (err) {
      if (err.message !== '鉴权失败') message.error(err.message);
    } finally {
      setBusyName('');
    }
  };

  const columns = [
    {
      title: '序号',
      dataIndex: 'index',
      key: 'index',
      width: 70,
      render: (idx) => <Tag color={idx === 1 ? 'blue' : 'default'}>#{idx}</Tag>,
    },
    {
      title: '备份文件名',
      dataIndex: 'name',
      key: 'name',
      render: (name) => <Text code>{name}</Text>,
    },
    {
      title: '创建时间',
      dataIndex: 'mtime',
      key: 'mtime',
      width: 180,
    },
    {
      title: '大小',
      dataIndex: 'size',
      key: 'size',
      width: 110,
      render: (s) => formatBytes(s),
    },
    {
      title: '操作',
      key: 'action',
      width: 140,
      render: (_, rec) => (
        <Popconfirm
          title={`确认回滚配置至 ${rec.name}？`}
          description="系统会先执行 mihomo -t 预检并保留当前配置快照。"
          okText="确认回滚"
          cancelText="取消"
          onConfirm={() => handleRollback(rec.name)}
        >
          <Button
            size="small"
            icon={<RollbackOutlined />}
            loading={busyName === rec.name}
          >
            回滚此版本
          </Button>
        </Popconfirm>
      ),
    },
  ];

  return (
    <Card
      title={
        <span>
          <HistoryOutlined style={{ marginRight: 8 }} />
          历史配置备份与一键回滚
        </span>
      }
    >
      <Table
        rowKey="name"
        size="middle"
        columns={columns}
        dataSource={backups || []}
        pagination={false}
        locale={{ emptyText: '暂无历史备份（每次配置更新时会自动保留最近 5 份）' }}
      />
    </Card>
  );
}
