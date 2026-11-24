//! 文件列表排序控件（M2a Task 15）：名称/修改时间双按钮，独立一行放在
//! 路径工具行之下，避免挤压面包屑与动作按钮；窄栏可横向滚动。
//!
//! 可访问性：按钮为原生 button（键盘 Enter/Space 可操作）；当前键以
//! `aria-pressed` 标注，`aria-label`/title 同时说明当前方向与点击后的
//! 方向；箭头图标 `aria-hidden`，状态不依赖视觉符号。

import { useTranslation } from 'react-i18next'
import { nextSortState, type SortKey, type SortState } from './sorting'

export interface SortControlsProps {
  sort: SortState
  onChange: (next: SortState) => void
  /** 测试与调试用的 testid 前缀（`local` / `remote`）。 */
  testIdPrefix: string
}

const SORT_ITEMS: ReadonlyArray<{ key: SortKey; labelKey: 'sftp.sortName' | 'sftp.sortMtime' }> = [
  { key: 'name', labelKey: 'sftp.sortName' },
  { key: 'mtime', labelKey: 'sftp.sortMtime' },
]

export default function SortControls({ sort, onChange, testIdPrefix }: SortControlsProps) {
  const { t } = useTranslation()
  return (
    <div className="sftp-sortbar" role="group" aria-label={t('sftp.sortGroup')}>
      {SORT_ITEMS.map(({ key, labelKey }) => {
        const active = sort.key === key
        const label = t(labelKey)
        const direction = t(
          sort.direction === 'asc' ? 'sftp.sortAscending' : 'sftp.sortDescending',
        )
        const nextDirection = t(
          sort.direction === 'asc' ? 'sftp.sortDescending' : 'sftp.sortAscending',
        )
        const ariaLabel = active
          ? t('sftp.sortActiveLabel', { label, direction, next: nextDirection })
          : t('sftp.sortInactiveLabel', { label })
        return (
          <button
            key={key}
            type="button"
            className="sftp-sort-btn"
            data-testid={`${testIdPrefix}-sort-${key}`}
            data-sort-key={key}
            data-sort-direction={active ? sort.direction : undefined}
            aria-pressed={active}
            aria-label={ariaLabel}
            title={ariaLabel}
            onClick={() => onChange(nextSortState(sort, key))}
          >
            <span>{label}</span>
            <span className="sftp-sort-arrow" aria-hidden="true">
              {active && sort.direction === 'desc' ? '↓' : '↑'}
            </span>
          </button>
        )
      })}
    </div>
  )
}