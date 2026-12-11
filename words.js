'use strict';

/**
 * 词库
 * - 想增加题目，直接往数组里追加 { word: '词语', category: '分类' } 即可。
 * - category 会作为猜词者的提示显示。
 * - 词语建议使用 2~4 个汉字，避免过于生僻。
 */
module.exports = [
  // 动物
  { word: '熊猫', category: '动物' },
  { word: '长颈鹿', category: '动物' },
  { word: '企鹅', category: '动物' },
  { word: '大象', category: '动物' },
  { word: '螃蟹', category: '动物' },
  { word: '猫头鹰', category: '动物' },
  { word: '刺猬', category: '动物' },
  { word: '章鱼', category: '动物' },
  { word: '蜗牛', category: '动物' },
  { word: '孔雀', category: '动物' },
  { word: '海豚', category: '动物' },
  { word: '松鼠', category: '动物' },
  { word: '树懒', category: '动物' },
  { word: '河马', category: '动物' },
  { word: '蜜蜂', category: '动物' },

  // 食物
  { word: '火锅', category: '食物' },
  { word: '冰淇淋', category: '食物' },
  { word: '汉堡', category: '食物' },
  { word: '拉面', category: '食物' },
  { word: '粽子', category: '食物' },
  { word: '糖葫芦', category: '食物' },
  { word: '西瓜', category: '食物' },
  { word: '蛋糕', category: '食物' },
  { word: '披萨', category: '食物' },
  { word: '煎蛋', category: '食物' },
  { word: '咖啡', category: '食物' },
  { word: '棒棒糖', category: '食物' },
  { word: '爆米花', category: '食物' },
  { word: '寿司', category: '食物' },
  { word: '奶茶', category: '食物' },

  // 自然
  { word: '彩虹', category: '自然' },
  { word: '火山', category: '自然' },
  { word: '月亮', category: '自然' },
  { word: '向日葵', category: '自然' },
  { word: '龙卷风', category: '自然' },
  { word: '雪山', category: '自然' },
  { word: '瀑布', category: '自然' },
  { word: '仙人掌', category: '自然' },
  { word: '流星', category: '自然' },
  { word: '蘑菇', category: '自然' },
  { word: '闪电', category: '自然' },
  { word: '蒲公英', category: '自然' },
  { word: '极光', category: '自然' },
  { word: '沙漏', category: '物品' },

  // 生活物品
  { word: '雨伞', category: '物品' },
  { word: '眼镜', category: '物品' },
  { word: '牙刷', category: '物品' },
  { word: '闹钟', category: '物品' },
  { word: '台灯', category: '物品' },
  { word: '风筝', category: '物品' },
  { word: '钥匙', category: '物品' },
  { word: '剪刀', category: '物品' },
  { word: '行李箱', category: '物品' },
  { word: '相机', category: '物品' },
  { word: '耳机', category: '物品' },
  { word: '放大镜', category: '物品' },
  { word: '雨靴', category: '物品' },
  { word: '气球', category: '物品' },
  { word: '邮票', category: '物品' },

  // 交通
  { word: '自行车', category: '交通' },
  { word: '热气球', category: '交通' },
  { word: '潜水艇', category: '交通' },
  { word: '火车', category: '交通' },
  { word: '帆船', category: '交通' },
  { word: '滑板', category: '交通' },
  { word: '直升机', category: '交通' },
  { word: '火箭', category: '交通' },
  { word: '独轮车', category: '交通' },
  { word: '公交车', category: '交通' },

  // 运动
  { word: '篮球', category: '运动' },
  { word: '滑雪', category: '运动' },
  { word: '游泳', category: '运动' },
  { word: '跳绳', category: '运动' },
  { word: '射箭', category: '运动' },
  { word: '乒乓球', category: '运动' },
  { word: '冲浪', category: '运动' },
  { word: '举重', category: '运动' },
  { word: '瑜伽', category: '运动' },
  { word: '攀岩', category: '运动' },

  // 职业
  { word: '医生', category: '职业' },
  { word: '宇航员', category: '职业' },
  { word: '厨师', category: '职业' },
  { word: '消防员', category: '职业' },
  { word: '魔术师', category: '职业' },
  { word: '摄影师', category: '职业' },
  { word: '园丁', category: '职业' },
  { word: '侦探', category: '职业' },
  { word: '画家', category: '职业' },
  { word: '邮递员', category: '职业' },

  // 动作与日常
  { word: '刷牙', category: '动作' },
  { word: '打喷嚏', category: '动作' },
  { word: '钓鱼', category: '动作' },
  { word: '放风筝', category: '动作' },
  { word: '堆雪人', category: '动作' },
  { word: '看书', category: '动作' },
  { word: '睡觉', category: '动作' },
  { word: '拍照', category: '动作' },
  { word: '唱歌', category: '动作' },
  { word: '洗碗', category: '动作' },
  { word: '打哈欠', category: '动作' },

  // 建筑与场所
  { word: '金字塔', category: '建筑' },
  { word: '长城', category: '建筑' },
  { word: '摩天轮', category: '建筑' },
  { word: '城堡', category: '建筑' },
  { word: '灯塔', category: '建筑' },
  { word: '帐篷', category: '物品' },
  { word: '秋千', category: '物品' },
  { word: '滑梯', category: '物品' },
  { word: '风车', category: '建筑' },
  { word: '水族馆', category: '建筑' },

  // 节日与幻想
  { word: '龙', category: '幻想' },
  { word: '美人鱼', category: '幻想' },
  { word: '独角兽', category: '幻想' },
  { word: '外星人', category: '幻想' },
  { word: '圣诞树', category: '节日' },
  { word: '雪人', category: '节日' },
  { word: '南瓜灯', category: '节日' },
  { word: '红包', category: '节日' },
  { word: '烟花', category: '节日' },
  { word: '木乃伊', category: '幻想' },
];
