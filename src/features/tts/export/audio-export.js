/**
 * 整本音频导出功能入口：注册「转音频」顶栏按钮与右侧抽屉。
 * 具体状态与任务生命周期在 controller.js，本文件只负责装配。
 */
import { Disposable } from '../../registry.js';
import { createExportController } from './controller.js';

export const audioExportFeature = {
  id: 'audioExport',
  deps: ['tts'],

  /** @param {any} ctx */
  async activate(ctx) {
    const d = new Disposable();
    const controller = createExportController(ctx);
    await controller.init();

    ctx.ui.registerPanel('audioExport', {
      title: '文章转音频',
      side: 'right',
      render: (container) => controller.mount(container),
    });

    d.add(ctx.ui.addToolbarButton({
      id: 'audioExport',
      label: '转音频',
      title: '整本转音频（ZIP）',
      onClick: () => ctx.ui.togglePanel('audioExport'),
    }));

    d.add(() => {
      ctx.ui.unregisterPanel('audioExport');
      controller.destroy();
    });

    return d;
  },
};