import { PlayIcon } from "@assets/icons";
import { executeRequestInAsync } from "@modules/app/requestExecutor";
import { setLimit } from "@modules/queryPanel/context/queryPanelSlice";
import { useQueryPanelDispatch } from "@modules/queryPanel/QueryPanelProvider";
import useQueryPanelState from "@modules/queryPanel/useQueryPanelState";
import { Input, Stack } from "@uicore";
import { useEffect, useState } from "react";
import styles from "./styles.module.scss";

enum LimitSaveState {
  Default = 1,
  Dirty,
  Saved,
}

const QueryLimit = (): JSX.Element => {
  const { limit, activeEditor } = useQueryPanelState();
  const limitStr = limit === undefined || limit === 0 ? "" : limit.toString();
  const [value, setValue] = useState(limitStr);
  const [limitSaveState, setLimitSaveState] = useState(LimitSaveState.Default);
  const [isFocused, setIsFocused] = useState(false);
  const dispatch = useQueryPanelDispatch();
  const saveLimit = () => {
    const newLimit = value ? parseInt(value) : 0;
    dispatch(setLimit(newLimit));
    executeRequestInAsync("updateConfig", { limit: newLimit });
    setLimitSaveState(LimitSaveState.Saved);
    setTimeout(() => {
      setLimitSaveState(LimitSaveState.Default);
    }, 2000);
  };

  useEffect(() => {
    setValue(limitStr);
  }, [limitStr, activeEditor?.filepath]);

  useEffect(() => {
    if (value && value !== limitStr) {
      setLimitSaveState(LimitSaveState.Dirty);
    } else if (limitSaveState !== LimitSaveState.Saved) {
      setLimitSaveState(LimitSaveState.Default);
    }
  }, [value, limitStr]);

  return (
    <div className={styles.container}>
      <Stack className={styles.limitContainer}>
        <label className={styles.label} htmlFor="query-limit">
          Limit
        </label>
        <div
          className={[
            styles.content,
            isFocused ? styles.active : styles.inactive,
          ].join(" ")}
        >
          <Input
            id="query-limit"
            type="number"
            value={value}
            onChange={(e) => {
              const newValue = e.target.value.replace(/[^\d]/g, "");
              setValue(newValue);
            }}
            className={styles.input}
            onFocus={() => {
              setIsFocused(true);
            }}
            onBlur={() => {
              setIsFocused(false);
            }}
          />

          <div
            className={[
              styles.playButton,
              activeEditor?.filepath?.endsWith(".sql")
                ? styles.active
                : styles.inactive,
            ].join(" ")}
            onClick={() => {
              if (activeEditor?.filepath?.endsWith(".sql")) {
                executeRequestInAsync("executeQueryFromActiveWindow", {
                  limit: value ? parseInt(value) : 0,
                });
              }
            }}
          >
            <PlayIcon />
          </div>
        </div>
      </Stack>
      {limitSaveState !== LimitSaveState.Default && (
        <Stack className={styles.saveContainer}>
          <div>Set as default</div>
          {limitSaveState === LimitSaveState.Dirty ? (
            <div className={styles.saveButton} onClick={saveLimit}>
              Save
            </div>
          ) : (
            <div className={styles.saveButton}>Saved</div>
          )}
        </Stack>
      )}
    </div>
  );
};

export default QueryLimit;
