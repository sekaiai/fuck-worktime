<script setup lang="ts">
import { computed, shallowRef } from 'vue';
import { storeToRefs } from 'pinia';

import { useHomeStore } from '../../stores/home';
import { buildWorkTypeOptions } from '../../utils/work-types';

const homeStore = useHomeStore();
const {
  projects,
  weekFillDefaults,
  weekTheme,
  weekFillMinContentLength,
  weekFillMaxContentLength,
  isWeekFillGenerating,
  editableDates,
} = storeToRefs(homeStore);

const workTypeOptions = computed(() =>
  buildWorkTypeOptions(homeStore.getWorkTypesForProject(weekFillDefaults.value.projectId)),
);
const isMobileFieldsExpanded = shallowRef(false);

function onProjectChange(event: Event): void {
  void homeStore.setWeekFillDefaultProject((event.target as HTMLSelectElement).value);
}

function onWorkTypeChange(event: Event): void {
  homeStore.setWeekFillDefaultWorkType((event.target as HTMLSelectElement).value);
}

function onHoursInput(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value);
  homeStore.setWeekFillDefaultHours(Number.isFinite(value) ? value : 0);
}

function onThemeInput(event: Event): void {
  homeStore.setWeekTheme((event.target as HTMLInputElement).value);
}

function onMinContentLengthInput(event: Event): void {
  homeStore.setWeekFillMinContentLength(Number((event.target as HTMLInputElement).value));
}

function onMaxContentLengthInput(event: Event): void {
  homeStore.setWeekFillMaxContentLength(Number((event.target as HTMLInputElement).value));
}

function onGenerate(): void {
  void homeStore.generateWeekFillForDates(editableDates.value);
}

function onGenerateFromLastWeek(): void {
  void homeStore.generateWeekFillFromLastWeek();
}

function toggleMobileFields(): void {
  isMobileFieldsExpanded.value = !isMobileFieldsExpanded.value;
}
</script>

<template>
  <section class="wf-toolbar">
    <button
      type="button"
      class="wf-toolbar__toggle"
      aria-controls="week-fill-toolbar-fields"
      :aria-expanded="isMobileFieldsExpanded"
      @click="toggleMobileFields"
    >
      {{ isMobileFieldsExpanded ? '收起填写项' : '展开填写项' }}
    </button>

    <div
      id="week-fill-toolbar-fields"
      class="wf-toolbar__fields"
      :class="{ 'is-expanded': isMobileFieldsExpanded }"
    >
      <div class="wf-toolbar__defaults">
        <span class="wf-toolbar__label">项目</span>
        <select :value="weekFillDefaults.projectId" @change="onProjectChange">
          <option value="">选择项目</option>
          <option v-for="project in projects" :key="project.id" :value="project.id">
            {{ project.title }}
          </option>
        </select>
        <span class="wf-toolbar__label">类型</span>
        <select
          :value="weekFillDefaults.itemId"
          :disabled="!weekFillDefaults.projectId"
          @change="onWorkTypeChange"
        >
          <option value="">选择工时类型</option>
          <option v-for="option in workTypeOptions" :key="option.id" :value="option.id">
            {{ option.name }}
          </option>
        </select>
        <span class="wf-toolbar__label">工时</span>
        <input type="number" min="0.5" step="0.5" :value="weekFillDefaults.hours" @input="onHoursInput" />
        <div class="wf-toolbar__length">
          <span class="wf-toolbar__label">AI生成字数</span>
          <input
            aria-label="最小字数"
            type="number"
            min="1"
            max="200"
            :value="weekFillMinContentLength"
            @change="onMinContentLengthInput"
          />
          <span aria-hidden="true">至</span>
          <input
            aria-label="最大字数"
            type="number"
            min="1"
            max="200"
            :value="weekFillMaxContentLength"
            @change="onMaxContentLengthInput"
          />
        </div>
      </div>

      <div class="wf-toolbar__theme">
        <span class="wf-toolbar__label">工作内容</span>
        <input
          type="text"
          placeholder="例如：完成工作台重构与联调"
          :value="weekTheme"
          @input="onThemeInput"
        />
      </div>
    </div>

    <div class="wf-toolbar__actions">
      <button
        type="button"
        class="wf-toolbar__generate wf-toolbar__generate--previous"
        :disabled="isWeekFillGenerating || editableDates.length === 0"
        @click="onGenerateFromLastWeek"
      >
        {{ isWeekFillGenerating ? '生成中…' : `🗓 AI 根据上周生成 ${editableDates.length} 天` }}
      </button>
      <button
        type="button"
        class="wf-toolbar__generate"
        :disabled="isWeekFillGenerating || editableDates.length === 0"
        @click="onGenerate"
      >
        {{ isWeekFillGenerating ? '生成中…' : `✨ AI 生成待填 ${editableDates.length} 天` }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.wf-toolbar {
  display: grid;
  gap: 0.7rem;
  padding: 0.9rem 1.1rem;
  background: var(--color-bg-panel-blur);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-xl);
  box-shadow: var(--shadow-soft);
}

.wf-toolbar__defaults,
.wf-toolbar__theme {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
}

.wf-toolbar__fields {
  display: contents;
}

.wf-toolbar__toggle {
  display: none;
}

.wf-toolbar__label {
  font-size: 0.8rem;
  font-weight: 600;
  color: var(--color-text-secondary);
  white-space: nowrap;
}

.wf-toolbar select,
.wf-toolbar input {
  padding: 0.45rem 0.6rem;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: var(--color-bg-panel);
  font-family: inherit;
  font-size: 0.85rem;
  color: var(--color-text-primary);
}

.wf-toolbar__theme > input {
  flex: 1;
  min-width: 12rem;
}

.wf-toolbar__length {
  display: flex;
  align-items: center;
  gap: 0.35rem;
}

.wf-toolbar__length input {
  width: 4.5rem;
}

.wf-toolbar__generate {
  border: 0;
  border-radius: var(--radius-md);
  padding: 0.55rem 1.1rem;
  background: var(--color-primary);
  color: #fff;
  font-family: inherit;
  font-size: 0.88rem;
  font-weight: 600;
  cursor: pointer;
}

.wf-toolbar__actions {
  display: flex;
  justify-self: end;
  gap: 0.55rem;
  flex-wrap: wrap;
}

.wf-toolbar__generate--previous {
  background: var(--color-bg-panel);
  box-shadow: inset 0 0 0 1px var(--color-primary);
  color: var(--color-primary);
}

.wf-toolbar__generate--previous:hover:not(:disabled) {
  background: var(--color-primary);
  color: #fff;
}

.wf-toolbar__generate:hover:not(:disabled) {
  background: var(--color-primary-strong);
}

.wf-toolbar__generate:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* 移动端：控件全宽堆叠，按钮等宽 */
@media (max-width: 767px) {
  .wf-toolbar {
    padding: 0.75rem 0.9rem;
    gap: 0.5rem;
  }

  .wf-toolbar__defaults {
    flex-direction: column;
    align-items: stretch;
  }

  .wf-toolbar__toggle {
    display: inline-flex;
    align-items: center;
    justify-self: start;
    min-height: 44px;
    border: 0;
    padding: 0.25rem 0;
    background: transparent;
    color: var(--color-primary);
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }

  .wf-toolbar__fields {
    display: none;
  }

  .wf-toolbar__fields.is-expanded {
    display: grid;
    gap: 0.5rem;
  }

  .wf-toolbar select,
  .wf-toolbar input {
    min-width: 0;
    font-size: 1rem;
    padding: 0.55rem 0.65rem;
    width: 100%;
  }

  .wf-toolbar__theme {
    flex-direction: column;
    align-items: stretch;
  }

  .wf-toolbar__theme > input {
    min-width: 0;
  }

  .wf-toolbar__length {
    width: 100%;
  }

  .wf-toolbar__length input {
    width: 5.5rem;
  }

  .wf-toolbar__actions {
    justify-self: stretch;
    flex-direction: column;
  }

  .wf-toolbar__generate {
    min-height: 44px;
    font-size: 0.9rem;
  }
}
</style>
