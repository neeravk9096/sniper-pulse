import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

function loadSniperPulseCore() {
  const htmlPath = path.resolve(process.cwd(), 'index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const match = html.match(/<script id="sniper-pulse-core">([\s\S]*?)<\/script>/);
  assert.ok(match && match[1], 'index.html must contain <script id="sniper-pulse-core">');

  const sandbox: Record<string, unknown> = {
    globalThis: {} as Record<string, unknown>,
    Math,
    Number,
    Object,
    Array,
    Boolean,
    String,
    JSON,
    Error
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(match[1], sandbox);
  const core = sandbox.SniperPulseCore as Record<string, any>;
  assert.ok(core, 'SniperPulseCore must be attached to global scope');
  return core;
}

const core = loadSniperPulseCore();

test('MissionRegistry defines 12 handcrafted escalating missions', () => {
  const { MISSIONS } = core;
  assert.equal(MISSIONS.length, 12);
  const ids = new Set<number>();
  for (let i = 0; i < MISSIONS.length; i++) {
    const m = MISSIONS[i];
    assert.equal(m.id, i + 1);
    assert.ok(!ids.has(m.id));
    ids.add(m.id);
    assert.ok(m.name.length > 0);
    assert.ok(m.buildings.length >= 2);
    assert.ok(m.entities.filter((e: any) => e.required).length >= 3, `Mission ${m.id} should have >=3 required targets`);
  }
  // Distance and wind escalate from Mission 1 to Mission 12
  assert.ok(MISSIONS[11].distance > MISSIONS[0].distance * 2.5);
  assert.ok(MISSIONS[11].windSpeed > MISSIONS[0].windSpeed * 10);
});

test('BallisticSolver computes quadratic gravity drop and wind drift', () => {
  const { BallisticSolver } = core;
  const near = BallisticSolver.computeOffsets(150, 5.0, 1);
  const far = BallisticSolver.computeOffsets(300, 5.0, 1);

  assert.ok(near.dropMeters < 0, 'gravity drop must be downward (negative y)');
  assert.ok(far.dropMeters < near.dropMeters * 3.5, 'drop scales quadratically with distance');
  assert.ok(near.windMeters > 0, 'positive windDir pushes right');
  assert.ok(far.windMeters > near.windMeters * 3.5, 'wind drift scales quadratically with distance');

  const leftWind = BallisticSolver.computeOffsets(250, 6.0, -1);
  assert.ok(leftWind.windMeters < 0, 'negative windDir pushes left');

  const calm = BallisticSolver.computeOffsets(250, 0, 1);
  assert.equal(calm.windMeters, 0);
});

test('BallisticSolver resolves compensated headshot and glass penetration accurately', () => {
  const { BallisticSolver } = core;
  const camera = { x: 0, y: 0, zoom: 4.0 };
  const viewW = 1440;
  const viewH = 900;
  const windSpeed = 4.0;
  const windDir = 1;

  const targetZ = 220;
  const headX = 10;
  const headY = 16.4; // feet at y=10, head center at y+6.4

  const entities = [
    { id: 1, type: 'glass', x: 0, y: 14, w: 30, h: 14, z: 218, alive: true, hp: 1 },
    { id: 2, type: 'vip', x: headX, y: 10, z: targetZ, alive: true, hp: 110, required: true }
  ];

  // Compensate aim point by subtracting wind & drop offsets so impact hits head center exactly
  const { dropMeters, windMeters } = BallisticSolver.computeOffsets(targetZ, windSpeed, windDir);
  const aimPoint = BallisticSolver.project3D(headX - windMeters, headY - dropMeters, targetZ, camera, viewW, viewH);

  const shot = BallisticSolver.resolveShot(
    aimPoint.sx,
    aimPoint.sy,
    entities,
    camera,
    viewW,
    viewH,
    windSpeed,
    windDir,
    { armorDamageMult: 1.0 }
  );

  assert.equal(shot.entity.id, 2);
  assert.equal(shot.zone, 'head');
  assert.equal(shot.critical, true);
  assert.equal(shot.fatal, true);
  assert.equal(shot.brokenGlass.length, 1, 'shot through glass must record shattered glass pane');
});

test('UpgradeSystem validates cash purchases, max caps, and persistence serialization', () => {
  const { UpgradeSystem } = core;
  let save = UpgradeSystem.createDefaultSave();
  assert.equal(save.unlockedMission, 1);
  assert.equal(save.upgrades.scopeZoom, 1);

  // Starting cash ($450) cannot afford Lv2 Scope Zoom ($650)
  const failBuy = UpgradeSystem.purchase(save, 'scopeZoom');
  assert.equal(failBuy.ok, false);
  assert.equal(failBuy.save.upgrades.scopeZoom, 1);

  // Award cash and purchase Scope Zoom & Silencer
  save = { ...save, cash: 2500 };
  const buy1 = UpgradeSystem.purchase(save, 'scopeZoom');
  assert.equal(buy1.ok, true);
  assert.equal(buy1.save.upgrades.scopeZoom, 2);
  assert.equal(buy1.save.cash, 2500 - 650);

  const statsLv1 = UpgradeSystem.getStats({ scopeZoom: 1, breathStability: 1, silencer: 1, explosiveRounds: 1 });
  const statsLv5 = UpgradeSystem.getStats({ scopeZoom: 5, breathStability: 5, silencer: 5, explosiveRounds: 5 });
  assert.equal(statsLv1.maxZoom, 4);
  assert.equal(statsLv5.maxZoom, 12);
  assert.ok(statsLv5.swayMultiplier < statsLv1.swayMultiplier);
  assert.ok(statsLv5.noiseRadius < statsLv1.noiseRadius);
  assert.ok(statsLv5.explosiveRadius > 0);

  // Serialize / deserialize round-trip
  const raw = UpgradeSystem.serializeSave(buy1.save);
  const restored = UpgradeSystem.deserializeSave(raw);
  assert.equal(JSON.stringify(restored), JSON.stringify(buy1.save));
});

test('GameStateMachine evaluates mission victory, alarm failure, and sniper death', () => {
  const { GameStateMachine, STATES, MISSIONS } = core;
  const fsm = new GameStateMachine();
  assert.equal(fsm.state, STATES.TITLE);
  assert.equal(fsm.toDatasetState(), 'title');

  fsm.transition(STATES.PLAYING);
  assert.equal(fsm.toDatasetState(), 'playing');
  fsm.transition(STATES.BULLET_CAM);
  assert.equal(fsm.toDatasetState(), 'playing');
  fsm.transition(STATES.PAUSED);
  assert.equal(fsm.toDatasetState(), 'paused');
  fsm.transition(STATES.MISSION_END);
  assert.equal(fsm.toDatasetState(), 'gameover');

  const aliveEntities = [
    { required: true, alive: true },
    { required: true, alive: false },
    { required: false, alive: true }
  ];
  assert.equal(GameStateMachine.evaluateMissionOutcome(aliveEntities, 20, 100).ended, false);
  assert.equal(GameStateMachine.evaluateMissionOutcome(aliveEntities, 100, 100).victory, false);
  assert.equal(GameStateMachine.evaluateMissionOutcome(aliveEntities, 100, 100).ended, true);
  assert.equal(GameStateMachine.evaluateMissionOutcome(aliveEntities, 0, 0).ended, true);

  const clearedEntities = [
    { required: true, alive: false },
    { required: true, alive: false },
    { required: false, alive: true }
  ];
  const win = GameStateMachine.evaluateMissionOutcome(clearedEntities, 15, 100);
  assert.equal(win.ended, true);
  assert.equal(win.victory, true);

  const rewards = GameStateMachine.computeMissionRewards(MISSIONS[0], {
    victory: true,
    shotsFired: 3,
    shotsHit: 3,
    headshots: 2,
    chainKills: 1,
    maxAlarm: 0
  });
  assert.equal(rewards.grade, 'S');
  assert.equal(rewards.ghost, true);
  assert.ok(rewards.totalCash > MISSIONS[0].bounty);
});
