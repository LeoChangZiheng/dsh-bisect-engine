/**
 * 二分定位任务引导文案：/bisect_engine 命令与 CLI 启动器共用，
 * 保证两个入口 steer 给模型的六步编排完全一致。
 * @module bisect-engine/guidance
 */

/**
 * 组装 steer 给模型的任务文本：输入 JSON（已剔除插件 config）+ 六步编排引导。
 * @param {object} input - task.json 内容（job_url 携带 build_id + failing_test 必有，其余可选），不含 config 段
 * @returns {string} 完整任务文本
 */
export function bisectTaskText(input) {
  return '基于以下输入做回归二分定位（job_url 携带 build_id，指向出问题那次 build）：\n'
    + JSON.stringify(input, null, 2)
    + '\n请用细粒度工具按以下步骤操作，判断由你完成：\n'
    + '1. jenkins_build 读 job_url 这次 build 的日志，围绕 failing_test 归纳失败特征基准。\n'
    + '2. 推导有序候选列表（测试包版本或 commit，首端 good、尾端 bad）；信息不足先向我追问，不要臆造。\n'
    + '3. jenkins_job_params 查该 job 参数面，确定承载候选的参数名与需固定的参数（如 node）。\n'
    + '4. 二分：每轮取中点，组装参数调 jenkins_trigger 触发复现，读返回日志判断失败特征是否与基准一致——一致记 bad，通过记 good，特征不符或部署/编译失败记不可判定并停止。\n'
    + '5. 收敛后把结果确认到 job 组建时可确认的最小输入参数（测试包版本或 commit）。\n'
    + '6. 调 bisect_save 汇总落盘（含 guilty 参数、逐轮证据、特征一致性说明），并向我回报结论。'
}