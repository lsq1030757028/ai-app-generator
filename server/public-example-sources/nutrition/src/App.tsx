import React, { useState } from 'react';

interface Result {
  bmi: number;
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  tier: 'low' | 'normal' | 'high';
}

const TIER_LABEL: Record<Result['tier'], string> = {
  low: '偏瘦',
  normal: '正常',
  high: '偏高',
};

const RECIPE = [
  { key: 'breakfast', label: '早餐', dish: '燕麦牛奶粥 + 水煮蛋 2 个' },
  { key: 'lunch', label: '午餐', dish: '鸡胸肉糙米饭 + 西兰花' },
  { key: 'dinner', label: '晚餐', dish: '清蒸鱼 + 杂粮面包 + 沙拉' },
];

function calc(heightCm: number, weightKg: number): Result {
  const heightM = heightCm / 100;
  const bmi = weightKg / (heightM * heightM);
  let factor = 30;
  let tier: Result['tier'] = 'high';
  if (bmi < 18.5) {
    factor = 38;
    tier = 'low';
  } else if (bmi < 24) {
    factor = 33;
    tier = 'normal';
  }
  const calories = weightKg * factor;
  return {
    bmi,
    calories,
    protein: (calories * 0.2) / 4,
    carbs: (calories * 0.5) / 4,
    fat: (calories * 0.3) / 9,
    tier,
  };
}

const fixed1 = (n: number) => n.toFixed(1);

export default function App() {
  const [height, setHeight] = useState('');
  const [weight, setWeight] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState('');

  const handleCalculate = () => {
    const h = parseFloat(height);
    const w = parseFloat(weight);
    if (!height.trim() || !weight.trim() || !isFinite(h) || !isFinite(w) || h <= 0 || w <= 0) {
      setError('请输入身高和体重');
      setResult(null);
      return;
    }
    setError('');
    setResult(calc(h, w));
  };

  const onEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') handleCalculate();
  };

  return (
    <div className="page">
      <header className="hero">
        <h1>营养计算器</h1>
        <p className="subtitle">根据身高体重，算出每日营养目标与食谱推荐</p>
      </header>

      <section className="card form-card">
        <div className="field">
          <label htmlFor="height-input">身高（厘米）</label>
          <input
            id="height-input"
            type="number"
            inputMode="decimal"
            placeholder="例如 175"
            value={height}
            onChange={(e) => setHeight(e.target.value)}
            onKeyDown={onEnter}
          />
        </div>
        <div className="field">
          <label htmlFor="weight-input">体重（公斤）</label>
          <input
            id="weight-input"
            type="number"
            inputMode="decimal"
            placeholder="例如 70"
            value={weight}
            onChange={(e) => setWeight(e.target.value)}
            onKeyDown={onEnter}
          />
        </div>
        <button type="button" className="calc-btn" onClick={handleCalculate}>
          计算
        </button>
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
      </section>

      {result ? (
        <>
          <section className="card results">
            <div className="result-row">
              <span className="result-label">BMI</span>
              <span className="result-value" data-testid="bmi-result">
                {fixed1(result.bmi)} kg/m²
              </span>
            </div>
            <div className="result-row">
              <span className="result-label">每日目标热量</span>
              <span className="result-value highlight" data-testid="total-calories">
                {Math.round(result.calories)} 千卡
              </span>
            </div>
            <p className="tier-note">体重状态：{TIER_LABEL[result.tier]}</p>

            <h2 className="section-title">每日营养占比（蛋白质 20% / 碳水 50% / 脂肪 30%）</h2>
            <div className="macro-list">
              <div className="macro">
                <div className="macro-head">
                  <span>蛋白质</span>
                  <span className="pct">20%</span>
                </div>
                <div className="macro-value" data-testid="protein-grams">{fixed1(result.protein)} 克</div>
                <div className="bar"><span style={{ width: '20%' }} /></div>
              </div>
              <div className="macro">
                <div className="macro-head">
                  <span>碳水化合物</span>
                  <span className="pct">50%</span>
                </div>
                <div className="macro-value" data-testid="carbs-grams">{fixed1(result.carbs)} 克</div>
                <div className="bar"><span style={{ width: '50%' }} /></div>
              </div>
              <div className="macro">
                <div className="macro-head">
                  <span>脂肪</span>
                  <span className="pct">30%</span>
                </div>
                <div className="macro-value" data-testid="fat-grams">{fixed1(result.fat)} 克</div>
                <div className="bar"><span style={{ width: '30%' }} /></div>
              </div>
            </div>
          </section>

          <section className="card recipe">
            <h2 className="section-title">今日食谱推荐</h2>
            <ul className="recipe-list">
              {RECIPE.map((item) => (
                <li key={item.key} className="recipe-item">
                  <span className="meal-label">{item.label}</span>
                  <span className="dish" data-testid={`recipe-${item.key}`}>{item.dish}</span>
                </li>
              ))}
            </ul>
          </section>
        </>
      ) : null}
    </div>
  );
}
