const getExitOutcome = (exitType) => {
  if (exitType === "TERMINATION") {
    return { exitStatus: "TERMINATED", employeeStatus: "TERMINATED", label: "TERMINATED" };
  }
  if (exitType === "RESIGNATION") {
    return { exitStatus: "SETTLED", employeeStatus: "INACTIVE", label: "RELIEVED" };
  }
  return { exitStatus: "SETTLED", employeeStatus: "INACTIVE", label: "SEPARATED" };
};

module.exports = { getExitOutcome };
