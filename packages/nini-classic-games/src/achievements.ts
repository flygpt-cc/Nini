/** Achievement definitions — ids are stable; progress stores only the ids. */

export interface AchievementDef {
  id: string;
  titleZh: string;
  description: string;
  icon: string;
}

export const ACHIEVEMENTS: readonly AchievementDef[] = [
  { id: 'first-play', titleZh: '初次登场', description: '完成第一局经典游戏', icon: 'star' },
  { id: 'first-clear', titleZh: '首胜', description: '第一次通关一款游戏', icon: 'trophy' },
  { id: 'ten-plays', titleZh: '十局', description: '累计完成 10 局', icon: 'flag' },
  { id: 'five-games', titleZh: '五福临门', description: '玩过 5 款不同的经典游戏', icon: 'cards' },
  { id: 'daily-three', titleZh: '每日三星', description: '完成当日全部 3 款每日挑战', icon: 'calendar' },
  { id: 'daily-streak-7', titleZh: '七日连续', description: '连续 7 天完成每日挑战', icon: 'fire' },
];

export const ACHIEVEMENT_IDS: readonly string[] = ACHIEVEMENTS.map((a) => a.id);
