import React from 'react';
import {
  Text as NativeText,
  TextInput as NativeTextInput,
  type TextProps,
  type TextInputProps,
} from 'react-native';
import { typography } from '../constants/typography';

export function Text({ style, ...props }: TextProps) {
  return <NativeText {...props} style={[typography.body, style]} />;
}

export function TextInput({ style, ...props }: TextInputProps) {
  return <NativeTextInput {...props} style={[typography.body, style]} />;
}
