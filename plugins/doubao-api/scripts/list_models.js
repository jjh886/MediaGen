// 图片和视频型号由插件清单统一发布，具体使用权限由豆包工作在生成时校验。
function main(ctx) {
  apiSessionRead(ctx)
  return {
    models: [{ model_id: 'doubao-api-text', display_name: '豆包工作 文本', task_kind: 'text' }],
  }
}
