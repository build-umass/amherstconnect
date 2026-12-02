import React, { createContext, useContext } from 'react';
import {
  Text as NativeText,
  TextInput as NativeTextInput,
  type TextProps,
  type TextInputProps,
} from 'react-native';
import { typography } from '../constants/typography';

// Nested Text inherits its parent's font; only the outermost Text gets the default.
const InsideText = createContext(false);

export function Text({ style, ...props }: TextProps) {
  const nested = useContext(InsideText);
  return (
    <InsideText.Provider value>
      <NativeText {...props} style={nested ? style : [typography.body, style]} />
    </InsideText.Provider>
  );
}

export function TextInput({ style, ...props }: TextInputProps) {
  return <NativeTextInput {...props} style={[typography.body, style]} />;
}
