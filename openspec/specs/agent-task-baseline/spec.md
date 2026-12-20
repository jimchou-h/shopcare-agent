# agent-task-baseline Specification

## Purpose

用隔离的合成订单复跑完整售后任务，核对业务终态、稳定性、耗时和模型用量，为后续版本提供可比较的开发基线。

## Requirements

### Requirement: Task outcomes
评测 SHALL 隔离合成任务并分别记录结果、调用用量与耗时，区分受控故障、离线和真实运行。
#### Scenario: Recover or fail
- **WHEN** 执行办理、取消或重试
- **THEN** 按预期回执、写入次数及状态判定，失败保留分母
#### Scenario: Missing usage
- **WHEN** 供应商未提供用量
- **THEN** 报告标明覆盖范围，不能把缺失当作零成本
