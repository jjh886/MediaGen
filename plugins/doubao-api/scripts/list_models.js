// 这是插件可请求的型号目录，实际模型权益由豆包工作在执行工具时校验。
function main(ctx) {
  apiSessionRead(ctx)
  return {
    models: [
      { model_id: 'doubao-api-text', display_name: '豆包工作 文本', task_kind: 'text' },
      ...Object.entries(DOUBAO_MEDIA_MODELS).map(([model_id, model]) => ({
        model_id,
        // 清单已发布媒体型号，这里只用于账号路由，避免账号页出现重复条目。
        catalog_hidden: true,
        display_name: model.value + '（豆包工作）',
        task_kind: model.kind,
      })),
    ],
  }
}
