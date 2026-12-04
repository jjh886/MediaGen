function main() {
  return {
    models: [
      {
        model_id: 'colab-minimax-h3-image',
        display_name: 'MiniMax H3-Image',
        task_kind: 'image',
        capabilities: {
          input_modalities: ['text', 'image'],
          output_modalities: ['image'],
          streaming: false,
          attachment_limits: { max_files: 16, file_bytes: 20971520 },
        },
      },
      {
        model_id: 'colab-minimax-h3',
        display_name: 'MiniMax H3',
        task_kind: 'video',
        capabilities: {
          input_modalities: ['text', 'image'],
          output_modalities: ['video'],
          streaming: false,
          attachment_limits: { max_files: 16, file_bytes: 20971520 },
        },
      },
    ],
  }
}
