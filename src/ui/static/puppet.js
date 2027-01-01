import { createPuppetStage } from '/puppet_stage.js';

const params = new URLSearchParams(location.search);
const id = (params.get('workId') || params.get('puppetId') || 'default').trim() || 'default';
const canvas = document.getElementById('puppet-stage');
const statusEl = document.getElementById('puppet-stage-status');

if (canvas) {
  const stage = createPuppetStage(canvas, { puppetId: id, statusEl });
  stage.loadPuppetStage(id);
}
