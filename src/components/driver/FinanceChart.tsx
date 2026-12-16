import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid } from 'recharts';

/** kWh by day or by month, slow AC under fast DC. Its own file: the chart library loads only with it. */
export default function FinanceChart({ bars, monthly }: { bars: { label: string; dc: number; ac: number }[]; monthly: boolean }) {
  return (
    <ResponsiveContainer width="100%" height={170}>
      <BarChart data={bars} margin={{ left: -24, right: 4 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="#F1F5F9" vertical={false} />
        <XAxis dataKey="label" tick={{ fontSize: 10, fill: '#94A3B8' }} axisLine={false} tickLine={false} interval={monthly ? 6 : 1} />
        <YAxis tick={{ fontSize: 10, fill: '#94A3B8' }} axisLine={false} tickLine={false} />
        <Tooltip contentStyle={{ borderRadius: 12, fontSize: 12 }} formatter={(v, n) => [`${v} кВт·ч`, n === 'dc' ? 'Быстрая DC' : 'Медленная AC']} />
        <Bar dataKey="ac" stackId="e" fill="#4F6BFF" radius={[0, 0, 0, 0]} />
        <Bar dataKey="dc" stackId="e" fill="#8FD61A" radius={[3, 3, 0, 0]} />
      </BarChart>
    </ResponsiveContainer>
  );
}
