import { Directive, ElementRef, booleanAttribute, effect, forwardRef, inject, input } from '@angular/core';
import { ControlValueAccessor, NG_VALUE_ACCESSOR } from '@angular/forms';
import { UiLanguageService } from '../i18n/ui-language.service';

@Directive({
  selector: 'input[appGroupedAmount]',
  host: {
    inputmode: 'decimal',
    '(input)': 'handleInput()',
    '(blur)': 'finishEditing()'
  },
  providers: [{ provide: NG_VALUE_ACCESSOR, useExisting: forwardRef(() => GroupedAmountDirective), multi: true }]
})
export class GroupedAmountDirective implements ControlValueAccessor {
  private readonly element = inject<ElementRef<HTMLInputElement>>(ElementRef).nativeElement;
  private readonly ui = inject(UiLanguageService);
  readonly allowNegative = input(false, { transform: booleanAttribute });
  private value: number | null = null;
  private display = '';
  private onChange: (value: number | null) => void = () => {};
  private onTouched: () => void = () => {};

  constructor() {
    effect(() => this.renderValue(this.ui.locale()));
  }

  writeValue(value: number | null | undefined): void {
    this.value = value ?? null;
    this.renderValue();
  }

  registerOnChange(callback: (value: number | null) => void): void { this.onChange = callback; }
  registerOnTouched(callback: () => void): void { this.onTouched = callback; }
  setDisabledState(disabled: boolean): void { this.element.disabled = disabled; }

  handleInput(): void {
    const { value, selectionStart } = this.element;
    const hungarian = this.ui.language() === 'hu';
    const decimal = hungarian ? ',' : '.';
    const group = hungarian ? '\u00a0' : ',';
    const ungroup = (text: string) => text.replace(hungarian ? /\s/g : /[\s,]/g, '');
    const raw = ungroup(value);
    const normalized = hungarian ? raw.replace('.', ',') : raw;
    const parsed = /\d/.test(normalized) ? Number(normalized.replace(decimal, '.')) : null;
    if (!/^-?\d*(?:[.,]\d*)?$/.test(normalized)
      || (parsed !== null && !Number.isFinite(parsed))
      || (!this.allowNegative() && normalized.startsWith('-'))) {
      this.element.value = this.display;
      return;
    }

    const [integer, fraction] = normalized.split(decimal);
    const digits = integer.replace(/^(-?)0+(?=\d)/, '$1');
    const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, group);
    const formatted = fraction === undefined ? grouped : grouped + decimal + fraction;
    if (formatted !== value) {
      this.element.value = formatted;
      const position = Math.max(0, ungroup(value.slice(0, selectionStart ?? value.length)).length - (integer.length - digits.length));
      let caret = 0;
      for (let characters = 0; caret < formatted.length && characters < position; caret++) {
        if (formatted[caret] !== group) characters++;
      }
      this.element.setSelectionRange(caret, caret);
    }
    this.display = formatted;
    this.value = parsed;
    this.onChange(this.value);
  }

  finishEditing(): void {
    this.renderValue();
    this.onTouched();
  }

  private renderValue(locale = this.ui.locale()): void {
    this.display = this.value === null ? '' : new Intl.NumberFormat(locale, { maximumFractionDigits: 20 }).format(this.value);
    this.element.value = this.display;
  }
}
