/** A pool and spa with one of nearly everything, for the settings page. */
export const BIG_POOL = `<Response><MSPConfig><Backyard><System-Id>0</System-Id><Name>Home</Name>
  <Sensor><System-Id>30</System-Id><Name>Air</Name><Type>SENSOR_AIR_TEMP</Type></Sensor>
  <Relay><System-Id>31</System-Id><Name>Garden Lights</Name></Relay>
  <Body-of-water><System-Id>1</System-Id><Name>Pool</Name><Type>BOW_POOL</Type>
    <Filter><System-Id>2</System-Id><Name>Filter Pump</Name><Filter-Type>FMT_VARIABLE_SPEED_PUMP</Filter-Type>
      <Min-Pump-Speed>18</Min-Pump-Speed><Max-Pump-Speed>100</Max-Pump-Speed></Filter>
    <Heater><System-Id>3</System-Id></Heater>
    <ColorLogic-Light><System-Id>4</System-Id><Name>Pool Light</Name><Type>COLOR_LOGIC_UCL</Type><V2-Active>no</V2-Active></ColorLogic-Light>
    <Relay><System-Id>5</System-Id><Name>Waterfall</Name><Function>RLY_WATERFALL</Function></Relay>
    <Relay><System-Id>7</System-Id><Name>Deck Jets</Name><Function>RLY_WATER_FEATURE</Function></Relay>
    <Relay><System-Id>8</System-Id><Name>Fire Pit</Name><Function>RLY_FIREPIT</Function></Relay>
    <Relay><System-Id>9</System-Id><Name>Fire Truck Slide</Name><Function>RLY_WATER_SLIDE</Function></Relay>
    <Chlorinator><System-Id>6</System-Id><Name>Chlorinator</Name></Chlorinator>
  </Body-of-water>
  <Body-of-water><System-Id>20</System-Id><Name>Spa</Name><Type>BOW_SPA</Type><Supports-Spillover>yes</Supports-Spillover>
    <Heater><System-Id>21</System-Id></Heater>
    <Pump><System-Id>22</System-Id><Name>Jets</Name><Type>PMP_SINGLE_SPEED</Type></Pump>
    <Pump><System-Id>23</System-Id><Name>Torch Pump</Name><Type>PMP_VARIABLE_SPEED_PUMP</Type>
      <Min-Pump-Speed>18</Min-Pump-Speed><Max-Pump-Speed>100</Max-Pump-Speed></Pump>
    <ColorLogic-Light><System-Id>24</System-Id><Name>Spa Light</Name><Type>COLOR_LOGIC_UCL</Type><V2-Active>yes</V2-Active></ColorLogic-Light>
    <ColorLogic-Light><System-Id>25</System-Id><Name>Step Light</Name><Type>COLOR_LOGIC_NEW</Type></ColorLogic-Light>
  </Body-of-water></Backyard></MSPConfig></Response>`;
