import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { RedisService } from 'src/core/services/redis/redis.service';
import { State } from 'src/schemas/state.schema';
import { Ulb } from 'src/schemas/ulb.schema';

/**
 * Union Territories have little or no ULB data, so their cities are listed here (from the design prototype),
 * keyed by a normalised State name. Used only when a State/UT has no active ULBs.
 */
const UT_CITIES: Record<string, string[]> = {
  'andaman and nicobar islands': ['Sri Vijaya Puram (Port Blair)'],
  chandigarh: ['Chandigarh'],
  'dadra and nagar haveli and daman and diu': ['Daman', 'Diu', 'Silvassa'],
  delhi: ['Delhi', 'New Delhi'],
  'jammu and kashmir': [
    'Anantnag',
    'Bandipora',
    'Baramulla',
    'Budgam',
    'Doda',
    'Ganderbal',
    'Jammu',
    'Kathua',
    'Kishtwar',
    'Kulgam',
    'Kupwara',
    'Poonch',
    'Pulwama',
    'Rajouri',
    'Ramban',
    'Reasi',
    'Samba',
    'Shopian',
    'Sopore',
    'Srinagar',
    'Udhampur',
  ],
  ladakh: ['Kargil', 'Leh'],
  lakshadweep: ['Agatti', 'Amini', 'Andrott', 'Kavaratti', 'Minicoy'],
  puducherry: ['Karaikal', 'Mahe', 'Ozhukarai', 'Puducherry', 'Yanam'],
};

// City name from a ULB name: drop words such as "Municipal Corporation" (rules from the design prototype).
const CITY_HEAD = /^(nagar (panchayat|parishad|palika)|(city |municipal )?corporation( of)?|greater)\s+/i;
const CITY_TAIL =
  /[\s,-]*(\((np|nt|new)\)|\b(notified area council|(city |town )?mun[ci]+[pi]+al (corporation|council|board)|(city |municipality )?corporation|town (council|committee)|nagar ?(pancha?ya?t|palika parishad|parishad|palika|nigam)|(town )?panch[ay]+t|cantt|np)|mun[ci]+[pil]+al?ity)\s*$/i;
const CITY_NAME: Record<string, string> = {
  'Bruhat Bengaluru Mahanagara Palike': 'Bengaluru (Bangalore)',
  'Brihanmumbai Municipal Corporation': 'Mumbai',
  'Amdavad Municipal Corporation': 'Ahmedabad',
  'Jaipur Municipal Corporation Greater': 'Jaipur',
  'Municipal Corporation Jaipur Heritage': 'Jaipur',
};

export function cityFromUlbName(ulbName: string): string {
  let name = ulbName.trim();
  if (CITY_NAME[name]) return CITY_NAME[name];
  let previous: string;
  do {
    previous = name;
    name = name.replace(CITY_TAIL, '').replace(CITY_HEAD, '');
  } while (name && name !== previous);
  name = name.trim() || previous;
  // An all-capitals name becomes Title Case.
  return name === name.toUpperCase() ? name.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase()) : name;
}

const normaliseStateName = (name: string) => name.toLowerCase().replace(/&/g, 'and').replace(/\s+/g, ' ').trim();

const CACHE_SECONDS = 60 * 60;
const cacheKey = (stateId: string) => `cop:cities:${stateId}`;

/** The City list for a State (Step 1): its ULBs' names as cities, or a UT's typed list. */
@Injectable()
export class CopCitiesService {
  private readonly logger = new Logger(CopCitiesService.name);

  constructor(
    @InjectModel(State.name) private readonly stateModel: Model<State>,
    @InjectModel(Ulb.name) private readonly ulbModel: Model<Ulb>,
    private readonly redisService: RedisService,
  ) {}

  /** Sorted, unique cities of an active State; [] for an unknown or inactive State. Cached for an hour. */
  async citiesOf(stateId: string): Promise<string[]> {
    if (!Types.ObjectId.isValid(stateId)) return [];
    try {
      const cached = await this.redisService.get(cacheKey(stateId));
      if (cached) return JSON.parse(cached) as string[];
    } catch (err) {
      this.logger.warn(`City cache read failed for ${stateId}: ${String(err)}`);
    }

    const state = await this.stateModel
      .findOne({ _id: stateId, isActive: { $ne: false } })
      .select('name')
      .lean()
      .exec();
    if (!state) return [];

    const ulbs = await this.ulbModel
      .find({ state: new Types.ObjectId(stateId), isActive: { $ne: false } })
      .select('name')
      .lean()
      .exec();
    const cities = ulbs.length
      ? [...new Set(ulbs.map((u) => cityFromUlbName(u.name)).filter(Boolean))].sort((a, b) => a.localeCompare(b))
      : (UT_CITIES[normaliseStateName(state.name)] ?? []);

    try {
      await this.redisService.set(cacheKey(stateId), cities, CACHE_SECONDS);
    } catch (err) {
      this.logger.warn(`City cache write failed for ${stateId}: ${String(err)}`);
    }
    return cities;
  }

  async isCityOf(stateId: string, city: string): Promise<boolean> {
    return (await this.citiesOf(stateId)).includes(city);
  }
}
